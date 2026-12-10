// Tests lib/plugin-nextcloud.ts end to end:
// copies the plugin into a temporary plugin directory, starts a mock of the
// Nextcloud OCS Provisioning API (XML responses, form-urlencoded bodies,
// App-Token basic auth), and calls the plugin over SCIM HTTP.
//
// Documented plugin behavior covered here:
// - deleteUser deactivates (disables) instead of deleting
// - group rename is only sent to the endpoint when the group id is a UUID
// - emails are synced (create/read/update) so Nextcloud can send notifications;
//   a dummy password is sent on createUser, with a dummy email fallback only
//   when the IdP sends none
// - duplicate user/group create and DELETE of a nonexistent group are
//   idempotent successes (endpoint "already exists"/"does not exist" failures
//   are caught); other endpoint failures map to SCIM status codes (404/409/500)
//   via the gateway's err.name "#<code>" convention
//
// Known deviation from the SCIM contract, asserted here as current behavior:
// - POST /Groups without externalId fails (plugin requires externalId)

import { expect, test, describe, afterAll } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'

const repoDir = path.join(import.meta.dir, '..')
const tmpDir = path.join(repoDir, 'test', 'tmp')
const pluginFile = path.join(tmpDir, 'lib', 'plugin-nextcloud.ts')
const configFile = path.join(tmpDir, 'config', 'plugin-nextcloud.json')
const pluginPort = 8892
const mockPort = 9892

const endpointAuth = 'Basic ' + Buffer.from('ncadmin:app-token-here').toString('base64')

// =================================================================================
// Mock Nextcloud OCS Provisioning API
// =================================================================================

type NcUser = { id: string, enabled: boolean, displayname: string, email: string }
type NcGroup = { name: string, displayName: string, members: Set<string> }

const users = new Map<string, NcUser>()
const groups = new Map<string, NcGroup>()
// every request the plugin made, for assertions on method/path/form body
const recorded: { method: string, path: string, form: Record<string, string> }[] = []
// failure injection: when nonzero, the next POST /users/<uid>/groups (add member)
// returns this OCS statuscode as a failure, then clears itself
let failAddMemberWith = 0

const resetMockState = () => {
  users.clear()
  groups.clear()
  recorded.length = 0
  failAddMemberWith = 0
  users.set('alice', { id: 'alice', enabled: true, displayname: 'Alice Anderson', email: 'alice@example.com' })
  users.set('bob', { id: 'bob', enabled: false, displayname: 'Bob Brown', email: 'bob@example.com' })
  // displayName defaults to the group id, as on a stock Nextcloud instance
  groups.set('staff', { name: 'staff', displayName: 'staff', members: new Set(['alice']) })
  groups.set('employees', { name: 'employees', displayName: 'employees', members: new Set(['alice', 'bob']) })
}
resetMockState()

const ocsXml = (dataXml: string, statuscode = 100, status = 'ok', message = 'OK') =>
  `<?xml version="1.0"?><ocs><meta><status>${status}</status><statuscode>${statuscode}</statuscode><message>${message}</message></meta><data>${dataXml}</data></ocs>`

const elements = (tag: string, values: string[]) =>
  `<${tag}>${values.map(v => `<element>${v}</element>`).join('')}</${tag}>`

const notFoundXml = (message: string) => ocsXml('', 998, 'failure', message)

const parseForm = (text: string): Record<string, string> => Object.fromEntries(new URLSearchParams(text))

const startMockApi = () => {
  return Bun.serve({
    port: mockPort,
    async fetch(req) {
      const url = new URL(req.url)
      const bodyText = await req.text()
      const form = parseForm(bodyText)
      recorded.push({ method: req.method, path: url.pathname, form })

      if (req.headers.get('authorization') !== endpointAuth) {
        return new Response(ocsXml('', 997, 'failure', 'Unauthorised'), { status: 401, headers: { 'content-type': 'text/xml' } })
      }
      if (req.headers.get('ocs-apirequest') !== 'true') {
        return new Response(ocsXml('', 996, 'failure', 'OCS-APIRequest header missing'), { status: 400, headers: { 'content-type': 'text/xml' } })
      }

      const p = url.pathname
      if (!p.startsWith('/ocs/v1.php/cloud')) return new Response(notFoundXml('No route'), { status: 404, headers: { 'content-type': 'text/xml' } })
      const route = p.replace('/ocs/v1.php/cloud', '')
      const sp = url.searchParams

      // --- users ---
      let m: RegExpMatchArray | null
      if ((m = route.match(/^\/users\/([^/]+)(\/.*)?$/))) {
        const userid = decodeURIComponent(m[1])
        const sub = m[2]
        if (req.method === 'GET' && !sub) {
          const u = users.get(userid)
          if (!u) return new Response(notFoundXml('The requested user could not be found'), { status: 404, headers: { 'content-type': 'text/xml' } })
          // quota as a nested object, the way real Nextcloud returns it
          return new Response(ocsXml(`<id>${u.id}</id><enabled>${u.enabled}</enabled><displayname>${u.displayname}</displayname><email>${u.email}</email><quota><free>5368709120</free><used>1048576</used><total>5368709120</total><relative>0</relative></quota>`), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'PUT' && (sub === '/disable' || sub === '/enable')) {
          const u = users.get(userid)
          if (!u) return new Response(ocsXml('', 101, 'failure', 'failure'), { status: 400, headers: { 'content-type': 'text/xml' } })
          u.enabled = sub === '/enable'
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'PUT' && !sub) {
          const u = users.get(userid)
          if (!u) return new Response(notFoundXml('User not found'), { status: 404, headers: { 'content-type': 'text/xml' } })
          if (form.key === 'displayname') u.displayname = form.value
          else if (form.key === 'email') u.email = form.value
          else if (form.key === 'enabled') u.enabled = form.value === 'true' || form.value === '1'
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'POST' && sub === '/groups') {
          if (failAddMemberWith) {
            const statuscode = failAddMemberWith
            failAddMemberWith = 0
            return new Response(ocsXml('', statuscode, 'failure', 'group does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          }
          const g = groups.get(form.groupid)
          const u = users.get(userid)
          if (!g) return new Response(ocsXml('', 102, 'failure', 'group does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          if (!u) return new Response(ocsXml('', 103, 'failure', 'user does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          g.members.add(userid)
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'DELETE' && sub === '/groups') {
          const g = groups.get(form.groupid)
          const u = users.get(userid)
          if (!g) return new Response(ocsXml('', 102, 'failure', 'group does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          if (!u) return new Response(ocsXml('', 103, 'failure', 'user does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          g.members.delete(userid)
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
      }
      if (route === '/users') {
        if (req.method === 'POST') {
          const userid = form.userid
          if (!userid) return new Response(ocsXml('', 101, 'failure', 'invalid argument'), { status: 400, headers: { 'content-type': 'text/xml' } })
          if (users.has(userid)) return new Response(ocsXml('', 102, 'failure', 'User already exists'), { status: 400, headers: { 'content-type': 'text/xml' } })
          users.set(userid, { id: userid, enabled: true, displayname: form.displayName || userid, email: form.email || '' })
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        // GET /users or /users?search=
        const search = (sp.get('search') || '').toLowerCase()
        const names = [...users.keys()].filter(id => !search || id.toLowerCase().includes(search))
        return new Response(ocsXml(elements('users', names)), { headers: { 'content-type': 'text/xml' } })
      }

      // --- groups ---
      if ((m = route.match(/^\/groups\/([^/]+)$/))) {
        const gid = decodeURIComponent(m[1])
        const g = groups.get(gid)
        if (req.method === 'GET') {
          if (!g) return new Response(notFoundXml('The requested group could not be found'), { status: 404, headers: { 'content-type': 'text/xml' } })
          // Nextcloud instances with group rename support return the stored
          // displayname next to the users list
          return new Response(ocsXml(`<displayname>${g.displayName}</displayname>` + elements('users', [...g.members])), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'PUT') {
          if (!g) return new Response(notFoundXml('Group not found'), { status: 404, headers: { 'content-type': 'text/xml' } })
          if (form.key === 'displayname') g.displayName = form.value
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        if (req.method === 'DELETE') {
          if (!g) return new Response(ocsXml('', 101, 'failure', 'group does not exist'), { status: 400, headers: { 'content-type': 'text/xml' } })
          groups.delete(gid)
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
      }
      if (route === '/groups') {
        if (req.method === 'POST') {
          const gid = form.groupid
          if (!gid) return new Response(ocsXml('', 101, 'failure', 'invalid input data'), { status: 400, headers: { 'content-type': 'text/xml' } })
          if (groups.has(gid)) return new Response(ocsXml('', 102, 'failure', 'group already exists'), { status: 400, headers: { 'content-type': 'text/xml' } })
          groups.set(gid, { name: gid, displayName: gid, members: new Set() })
          return new Response(ocsXml(''), { headers: { 'content-type': 'text/xml' } })
        }
        const search = (sp.get('search') || '').toLowerCase()
        const names = [...groups.keys()].filter(id => {
          if (!search) return true
          return id.toLowerCase().includes(search) || groups.get(id)!.displayName.toLowerCase().includes(search)
        })
        return new Response(ocsXml(elements('groups', names)), { headers: { 'content-type': 'text/xml' } })
      }

      return new Response(notFoundXml('No route'), { status: 404, headers: { 'content-type': 'text/xml' } })
    },
  })
}

// =================================================================================
// Setup: temp plugin dir + config pointing at the mock, then import the plugin
// =================================================================================

fs.rmSync(tmpDir, { recursive: true, force: true })
fs.mkdirSync(path.dirname(pluginFile), { recursive: true })
fs.mkdirSync(path.dirname(configFile), { recursive: true })
fs.copyFileSync(path.join(repoDir, 'lib', 'plugin-nextcloud.ts'), pluginFile)
const config = JSON.parse(fs.readFileSync(path.join(repoDir, 'config', 'plugin-nextcloud.json'), 'utf-8'))
config.scimgateway.port = pluginPort
config.scimgateway.log.loglevel.file = 'off'
config.scimgateway.log.loglevel.console = 'off'
// shipped config uses process.env.* references (bearer auth, no basic); the test
// copy uses literal values instead
config.scimgateway.auth.basic[0].username = 'gwadmin'
config.scimgateway.auth.basic[0].password = 'password'
config.scimgateway.auth.bearerToken[0].token = null
config.endpoint.entity.undefined.connection.baseUrls = [`http://localhost:${mockPort}`]
config.endpoint.entity.undefined.connection.auth.options.username = 'ncadmin'
config.endpoint.entity.undefined.connection.auth.options.password = 'app-token-here'
fs.writeFileSync(configFile, JSON.stringify(config, null, 2))

const mock = startMockApi()
await import(pluginFile)

const baseUrl = `http://localhost:${pluginPort}`
const gwAuth = 'Basic ' + Buffer.from('gwadmin:password').toString('base64')
const scimHeaders = { Authorization: gwAuth, 'Content-Type': 'application/scim+json' }

const scim = async (method: string, endpoint: string, body?: any) => {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: scimHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

afterAll(() => {
  mock.stop(true)
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// =================================================================================
// Tests
// =================================================================================

describe('plugin-nextcloud', () => {
  test('ping is reachable (unauthenticated health check)', async () => {
    const res = await fetch(`${baseUrl}/ping`)
    expect(res.status).toBe(200)
  })

  test('endpoint auth: plugin sends Nextcloud credentials and OCS-APIRequest header', async () => {
    resetMockState()
    const res = await scim('GET', '/Users/alice')
    // the mock rejects requests without basic auth ncadmin:app-token-here and
    // without OCS-APIRequest: true; a 200 proves both were sent
    expect(res.status).toBe(200)
    expect(recorded.length).toBeGreaterThan(0)
    expect(recorded[0].path).toContain('/ocs/v1.php/cloud/')
  })

  test('getUsers: list all users', async () => {
    const res = await scim('GET', '/Users?startIndex=1&count=100')
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(2)
    expect(res.body.Resources.map((u: any) => u.userName).sort()).toEqual(['alice', 'bob'])
    const bob = res.body.Resources.find((u: any) => u.userName === 'bob')
    expect(bob.id).toBe('bob')
    expect(bob.displayName).toBe('Bob Brown')
    expect(bob.name.formatted).toBe('Bob Brown')
    expect(bob.active).toBe(false) // disabled Nextcloud user maps to active=false
    const alice = res.body.Resources.find((u: any) => u.userName === 'alice')
    expect(alice.active).toBe(true)
  })

  // N+1 avoidance: an IdP that restricts attributes to userName (plus the
  // gateway's implicit id) must not trigger one GET /users/<uid> per user
  test('getUsers: attributes=userName skips per-user detail requests', async () => {
    resetMockState()
    const res = await scim('GET', '/Users?attributes=userName')
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(2)
    expect(res.body.Resources.map((u: any) => u.userName).sort()).toEqual(['alice', 'bob'])
    const detailGets = recorded.filter(r => r.method === 'GET' && /^\/ocs\/v1\.php\/cloud\/users\/[^/]+$/.test(r.path))
    expect(detailGets.length).toBe(0)
  })

  test('getUsers: unique lookup by id', async () => {
    const res = await scim('GET', '/Users/alice')
    expect(res.status).toBe(200)
    expect(res.body.id).toBe('alice')
    expect(res.body.userName).toBe('alice')
    expect(res.body.displayName).toBe('Alice Anderson')
    expect(res.body.active).toBe(true)
    // regression: real Nextcloud returns quota as a nested XML object; the
    // plugin must not stringify it into "[object Object]"
    expect(res.body.quota).toBeUndefined()
  })

  test('getUsers: filter userName eq', async () => {
    const res = await scim('GET', `/Users?filter=userName eq "bob"`)
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(1)
    expect(res.body.Resources[0].id).toBe('bob')
  })

  test('getUsers: unknown user returns 404', async () => {
    const res = await scim('GET', '/Users/nobody')
    expect(res.status).toBe(404)
  })

  test('getUsers: filter group.value eq returns members of the group', async () => {
    const res = await scim('GET', `/Users?filter=group.value eq "employees"`)
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(2)
    expect(res.body.Resources.map((u: any) => u.userName).sort()).toEqual(['alice', 'bob'])
  })

  test('createUser: forwards real SCIM email, dummy password', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'carol', displayName: 'Carol Chen', emails: [{ value: 'carol@example.com', type: 'work' }] })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('carol')

    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create).toBeDefined()
    expect(create!.form.userid).toBe('carol')
    expect(create!.form.displayName).toBe('Carol Chen')
    expect(create!.form.password).toBeDefined()
    expect(create!.form.password!.length).toBe(32)
    // real SCIM email forwarded so Nextcloud can send notifications
    expect(create!.form.email).toBe('carol@example.com')

    const get = await scim('GET', '/Users/carol')
    expect(get.status).toBe(200)
    expect(get.body.displayName).toBe('Carol Chen')
    expect(get.body.active).toBe(true)
    expect(get.body.emails).toEqual([{ value: 'carol@example.com', primary: true }])
    // the create response is built from a refetch; no "[object Object]" quota
    expect(JSON.stringify(res.body)).not.toContain('[object Object]')
  })

  test('createUser: no SCIM email falls back to dummy address', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'noemail' })
    expect(res.status).toBe(201)
    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create!.form.email).toBe('noemail@scim-provisioning.invalid')
  })

  test('createUser: singular email string (Authentik-style mapping) is accepted', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: '700000000', displayName: 'User Name (Authentik)', email: 'user.name@domain.de' })
    expect(res.status).toBe(201)
    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create!.form.email).toBe('user.name@domain.de')
    const get = await scim('GET', '/Users/700000000')
    expect(get.body.email).toBe('user.name@domain.de')
    expect(get.body.emails).toEqual([{ value: 'user.name@domain.de', primary: true }])
  })

  test('modifyUser: singular email string is applied', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Users/alice', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', value: { email: 'alice.authentik@example.com' } }],
    })
    expect(res.status).toBe(200)
    const edit = recorded.find(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/alice') && r.form.key === 'email')
    expect(edit).toBeDefined()
    expect(edit!.form.value).toBe('alice.authentik@example.com')
  })

  test('createUser: primary email preferred over secondary', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'multimail', emails: [{ value: 'old@example.com', type: 'home' }, { value: 'primary@example.com', type: 'work', primary: true }] })
    expect(res.status).toBe(201)
    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create!.form.email).toBe('primary@example.com')
  })

  test('createUser: work email preferred over other types when no primary', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'workmail', emails: [{ value: 'home@example.com', type: 'home' }, { value: 'work@example.com', type: 'work' }] })
    expect(res.status).toBe(201)
    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create!.form.email).toBe('work@example.com')
  })

  // Duplicate create is idempotent: the plugin catches Nextcloud OCS 102
  // ("User already exists") and reports success, so IdP retries don't error.
  test('createUser: duplicate user is idempotent success (contract: no 409 to IdP retries)', async () => {
    const res = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'alice' })
    expect(res.status).toBe(201)
  })

  test('modifyUser: displayName update uses OCS key/value edit', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Users/alice', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'displayName', value: 'Alice A. Updated' }],
    })
    expect(res.status).toBe(200)
    const edit = recorded.find(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/alice') && r.form.key === 'displayname')
    expect(edit).toBeDefined()
    expect(edit!.form.value).toBe('Alice A. Updated')
    const get = await scim('GET', '/Users/alice')
    expect(get.body.displayName).toBe('Alice A. Updated')
  })

  test('modifyUser: email update uses OCS key/value edit', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Users/alice', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', value: { emails: [{ value: 'alice.new@example.com', primary: true }] } }],
    })
    expect(res.status).toBe(200)
    const edit = recorded.find(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/alice') && r.form.key === 'email')
    expect(edit).toBeDefined()
    expect(edit!.form.value).toBe('alice.new@example.com')
    const get = await scim('GET', '/Users/alice')
    expect(get.body.emails).toEqual([{ value: 'alice.new@example.com', primary: true }])
  })

  test('modifyUser: active=false disables the Nextcloud user', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Users/alice', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'active', value: false }],
    })
    expect(res.status).toBe(200)
    expect(recorded.some(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/alice/disable'))).toBe(true)
    const get = await scim('GET', '/Users/alice')
    expect(get.body.active).toBe(false)
  })

  test('modifyUser: active=true re-enables the Nextcloud user', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Users/bob', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'active', value: true }],
    })
    expect(res.status).toBe(200)
    expect(recorded.some(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/bob/enable'))).toBe(true)
    const get = await scim('GET', '/Users/bob')
    expect(get.body.active).toBe(true)
  })

  test('deleteUser: deactivates instead of deleting (user stays, active=false)', async () => {
    resetMockState()
    const res = await scim('DELETE', '/Users/alice')
    expect(res.status).toBe(204)
    expect(recorded.some(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/alice/disable'))).toBe(true)
    // user must still exist on the endpoint, but disabled
    expect(users.has('alice')).toBe(true)
    expect(users.get('alice')!.enabled).toBe(false)
    const get = await scim('GET', '/Users/alice')
    expect(get.status).toBe(200)
    expect(get.body.active).toBe(false)
  })

  test('getGroups: list all groups', async () => {
    resetMockState()
    const res = await scim('GET', '/Groups?startIndex=1&count=100')
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(2)
    const ids = res.body.Resources.map((g: any) => g.id).sort()
    expect(ids).toEqual(['employees', 'staff'])
    // ncGroupToScim uses the group id as displayName
    const staff = res.body.Resources.find((g: any) => g.id === 'staff')
    expect(staff.displayName).toBe('staff')
    // members are not fetched unless requested
    expect(staff.members).toBeUndefined()
  })

  test('getGroups: members returned when requested', async () => {
    resetMockState()
    const res = await scim('GET', '/Groups?attributes=members')
    expect(res.status).toBe(200)
    const employees = res.body.Resources.find((g: any) => g.id === 'employees')
    expect(employees.members.map((m: any) => m.value).sort()).toEqual(['alice', 'bob'])
  })

  test('getGroups: unique lookup by displayName', async () => {
    const res = await scim('GET', `/Groups?filter=displayName eq "staff"`)
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(1)
    expect(res.body.Resources[0].id).toBe('staff')
  })

  test('getGroups: unknown group returns 404', async () => {
    const res = await scim('GET', '/Groups/nope')
    expect(res.status).toBe(404)
  })

  test('getGroups: filter members.value eq returns groups of the user', async () => {
    const res = await scim('GET', `/Groups?filter=members.value eq "bob"`)
    expect(res.status).toBe(200)
    expect(res.body.totalResults).toBe(1)
    expect(res.body.Resources[0].id).toBe('employees')
  })

  test('createGroup: creates group (id from externalId) and adds members', async () => {
    resetMockState()
    const uuid = '12345678-1234-4234-8234-123456789abc'
    const res = await scim('POST', '/Groups', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'Devs',
      externalId: uuid,
      members: [{ value: 'bob' }],
    })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe(uuid)

    expect(groups.has(uuid)).toBe(true)
    expect(groups.get(uuid)!.displayName).toBe('Devs')
    expect([...groups.get(uuid)!.members]).toEqual(['bob'])
  })

  // DEVIATION 1: the plugin requires externalId - POST /Groups with only
  // displayName fails with 400 "no displayName and externalId provided".
  // Duplicate create is idempotent: OCS 102 ("group exists") is caught and
  // reported as success so IdP retries don't error.
  test('createGroup: without externalId fails / duplicate is idempotent success', async () => {
    const noExternalId = await scim('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'solo' })
    expect(noExternalId.status).toBe(400)
    expect(noExternalId.body.detail).toContain('externalId')

    const duplicate = await scim('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'staff', externalId: 'staff' })
    expect(duplicate.status).toBe(201)
  })

  // REGRESSION (createGroup idempotency): addUserToGroup uses the same raw OCS
  // code 102 for "group does not exist" that createGroup uses for "already
  // exists". A member-add failure must surface as an error, not be swallowed
  // as idempotent success (which would silently drop the member).
  test('createGroup: member-add failure (addUserToGroup 102) is an error, not idempotent success', async () => {
    resetMockState()
    failAddMemberWith = 102
    const uuid = '12345678-1234-4234-8234-123456789def'
    const res = await scim('POST', '/Groups', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'Broken',
      externalId: uuid,
      members: [{ value: 'bob' }],
    })
    expect(res.status).toBe(404)
    // the group itself was created; only the member add failed and is reported
    expect(groups.has(uuid)).toBe(true)
    expect([...groups.get(uuid)!.members]).toEqual([])
  })

  test('modifyGroup: add and remove member on a non-UUID group', async () => {
    resetMockState()
    const res = await scim('PATCH', '/Groups/staff', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'add', path: 'members', value: [{ value: 'bob' }] }],
    })
    expect(res.status).toBe(204)
    expect([...groups.get('staff')!.members].sort()).toEqual(['alice', 'bob'])

    const res2 = await scim('PATCH', '/Groups/staff', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'remove', path: 'members', value: [{ value: 'bob' }] }],
    })
    expect(res2.status).toBe(204)
    // the DELETE /users/<uid>/groups call must carry groupid as form data
    const remove = recorded.find(r => r.method === 'DELETE' && r.path.endsWith('/ocs/v1.php/cloud/users/bob/groups'))
    expect(remove).toBeDefined()
    expect(remove!.form.groupid).toBe('staff')
    expect([...groups.get('staff')!.members]).toEqual(['alice'])
  })

  test('modifyGroup: displayName rename applied only for UUID group ids', async () => {
    resetMockState()
    const uuid = '87654321-4321-4321-8321-cba987654fed'
    groups.set(uuid, { name: uuid, displayName: 'Old Name', members: new Set() })

    // non-UUID id: rename is skipped (plugin logs a warning), members still work
    const res = await scim('PATCH', '/Groups/staff', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'displayName', value: 'New Staff Name' }],
    })
    expect(res.status).toBe(204)
    expect(groups.get('staff')!.displayName).toBe('staff') // unchanged

    // UUID id: rename is sent to the endpoint
    const res2 = await scim('PATCH', `/Groups/${uuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'displayName', value: 'Renamed Group' }],
    })
    expect(res2.status).toBe(204)
    expect(groups.get(uuid)!.displayName).toBe('Renamed Group')
  })

  test('deleteGroup: deletes the group', async () => {
    resetMockState()
    const res = await scim('DELETE', '/Groups/staff')
    expect(res.status).toBe(204)
    expect(groups.has('staff')).toBe(false)
  })

  // Deleting an unknown group is idempotent: the endpoint's "does not exist"
  // failure (OCS 101) is caught and reported as success.
  test('deleteGroup: unknown group is idempotent success (SCIM 204)', async () => {
    const res = await scim('DELETE', '/Groups/ghost')
    expect(res.status).toBe(204)
  })
})

// =================================================================================
// Authentik-style requests
// authentik provisions with externalId = authentik object UUID, references
// group members by the SCIM id of the user, and PATCHes changes.
// This is why the plugin's "group rename only for UUID ids" logic exists.
// =================================================================================

const authentikUserUuid = '9f1c0e2a-77b1-4a55-9d3e-1f2a3b4c5d6e'
const authentikGroupUuid = 'aa11bb22-cc33-4d44-8e55-ff6677889900'

describe('plugin-nextcloud (authentik-style requests)', () => {
  test('authentik user create: exact captured request shape (authentik 2026.11)', async () => {
    resetMockState()
    // this is the real body captured via mitmproxy from authentik 2026.11,
    // including the custom nextcloud_groups attribute from the property mapping
    const res = await scim('POST', '/Users', {
      userName: '10000',
      displayName: 'BRKID TEST SCIM (Authentik)',
      active: true,
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      externalId: 'b58dfaf0ebb26e9dbb7b220eaa497f4323c3d0c2df7443c4e17d10f1811a5b92',
      nextcloud_groups: [],
      email: 'scim@ugsanel.de',
    })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('10000') // Nextcloud userid comes from userName
    expect(res.body.displayName).toBe('BRKID TEST SCIM (Authentik)')
    expect(JSON.stringify(res.body)).not.toContain('[object Object]')

    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create).toBeDefined()
    expect(create!.form.userid).toBe('10000')
    expect(create!.form.displayName).toBe('BRKID TEST SCIM (Authentik)')
    // dummy password generated, real SCIM email (singular string from the
    // authentik property mapping) forwarded to Nextcloud
    expect(create!.form.password).toBeDefined()
    expect(create!.form.password!.length).toBe(32)
    expect(create!.form.email).toBe('scim@ugsanel.de')
  })

  test('authentik user create: full body with externalId, name, emails, photos', async () => {
    resetMockState()
    const res = await scim('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      externalId: authentikUserUuid,
      userName: 'jdoe',
      active: true,
      name: { formatted: 'John Doe', familyName: 'Doe', givenName: 'John' },
      displayName: 'John Doe',
      emails: [{ value: 'jdoe@example.com', type: 'work', primary: true }],
      photos: [{ type: 'avatar', value: 'https://authentik.example.com/avatar.png' }],
      preferredLanguage: 'en',
      locale: 'en',
    })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('jdoe') // Nextcloud userid comes from userName, not the authentik UUID

    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/users'))
    expect(create).toBeDefined()
    expect(create!.form.userid).toBe('jdoe')
    expect(create!.form.displayName).toBe('John Doe')
    // name.givenName/name.familyName alone (no displayName) would be joined;
    // with displayName present it wins
  })

  test('authentik user rename: multi-op PATCH (displayName + suspend)', async () => {
    resetMockState()
    await scim('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      externalId: authentikUserUuid,
      userName: 'jdoe',
      displayName: 'John Doe',
    })

    // authentik deactivates users with a path-less replace value object
    const res = await scim('PATCH', '/Users/jdoe', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [
        { op: 'replace', path: 'displayName', value: 'John D. Doe' },
        { op: 'replace', value: { active: false } },
      ],
    })
    expect(res.status).toBe(200)
    const edit = recorded.find(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/jdoe') && r.form.key === 'displayname')
    expect(edit).toBeDefined()
    expect(edit!.form.value).toBe('John D. Doe')
    expect(recorded.some(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/users/jdoe/disable'))).toBe(true)

    const get = await scim('GET', '/Users/jdoe')
    expect(get.body.displayName).toBe('John D. Doe')
    expect(get.body.active).toBe(false)
  })

  test('authentik suspend/reactivate user via active replace', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'jdoe', displayName: 'John Doe' })

    const res = await scim('PATCH', '/Users/jdoe', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }], // Entra-style string boolean, capitalized op
    })
    expect([200, 204]).toContain(res.status)
    const get = await scim('GET', '/Users/jdoe')
    // documented: gateway converts 'False' to boolean false
    expect(get.body.active).toBe(false)
  })

  test('authentik user delete: deactivates the Nextcloud user', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'jdoe', displayName: 'John Doe' })

    const res = await scim('DELETE', '/Users/jdoe')
    expect(res.status).toBe(204)
    expect(users.get('jdoe')!.enabled).toBe(false) // not deleted
  })

  // captured 2026-12-09 from authentik 2026.11 full sync: group create sends
  // displayName + externalId only, no members (memberships come as PATCHes later)
  test('authentik full-sync group create: displayName + externalId, no members', async () => {
    resetMockState()
    const res = await scim('POST', '/Groups', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'nextcloud_Testgroup_Sync',
      externalId: 'd3decddc-bdd1-4e92-b512-9556737fbc93',
    })
    expect(res.status).toBe(201)
    // Nextcloud group id is the authentik UUID, Location reflects it
    expect(res.body.id).toBe('d3decddc-bdd1-4e92-b512-9556737fbc93')
    expect(res.body.displayName).toBe('nextcloud_Testgroup_Sync')
    expect(res.body.members).toBeUndefined() // no members on a fresh full-sync create

    // unique lookup reads the stored displayname back (not just the gid)
    const get = await scim('GET', `/Groups/d3decddc-bdd1-4e92-b512-9556737fbc93`)
    expect(get.status).toBe(200)
    expect(get.body.id).toBe('d3decddc-bdd1-4e92-b512-9556737fbc93')
    expect(get.body.displayName).toBe('nextcloud_Testgroup_Sync')
    expect(get.body.members).toBeUndefined() // unique lookup without attributes=members

    // endpoint calls: POST /groups with the UUID as groupid, then displayName set
    const create = recorded.find(r => r.method === 'POST' && r.path.endsWith('/ocs/v1.php/cloud/groups'))
    expect(create).toBeDefined()
    expect(create!.form.groupid).toBe('d3decddc-bdd1-4e92-b512-9556737fbc93')
    const rename = recorded.find(r => r.method === 'PUT' && r.path.endsWith('/ocs/v1.php/cloud/groups/d3decddc-bdd1-4e92-b512-9556737fbc93') && r.form.key === 'displayname')
    expect(rename).toBeDefined()
    expect(rename!.form.value).toBe('nextcloud_Testgroup_Sync')

    expect(groups.get('d3decddc-bdd1-4e92-b512-9556737fbc93')!.displayName).toBe('nextcloud_Testgroup_Sync')
    expect(groups.get('d3decddc-bdd1-4e92-b512-9556737fbc93')!.members.size).toBe(0)
  })

  test('authentik group create: externalId UUID, displayName, members with $ref', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'jdoe', displayName: 'John Doe' })

    const res = await scim('POST', '/Groups', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      externalId: authentikGroupUuid,
      displayName: 'app-access',
      members: [{ value: 'jdoe', '$ref': `${baseUrl}/Users/jdoe` }],
    })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe(authentikGroupUuid)

    // UUID id, so the displayName rename must have been applied
    expect(groups.get(authentikGroupUuid)!.displayName).toBe('app-access')
    expect([...groups.get(authentikGroupUuid)!.members]).toEqual(['jdoe'])
  })

  test('authentik group membership add via PATCH', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'jdoe', displayName: 'John Doe' })
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'app-access', members: new Set() })

    const res = await scim('PATCH', `/Groups/${authentikGroupUuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'add', path: 'members', value: [{ value: 'jdoe' }] }],
    })
    expect(res.status).toBe(204)
    expect([...groups.get(authentikGroupUuid)!.members]).toEqual(['jdoe'])
  })

  // captured 2026-12-09 from authentik 2026.11: member remove encodes the user
  // in the path filter and sends no value array (unlike the add, which uses value)
  test('authentik group membership remove via path filter (captured shape)', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: '70199231', displayName: 'Test User' })
    groups.set('d3decddc-bdd1-4e92-b512-9556737fbc93', { name: 'd3decddc-bdd1-4e92-b512-9556737fbc93', displayName: 'nextcloud_Testgroup_Sync', members: new Set(['70199231']) })

    const res = await scim('PATCH', '/Groups/d3decddc-bdd1-4e92-b512-9556737fbc93', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [
        { op: 'remove', path: 'members[value eq "70199231"]' },
      ],
    })
    expect(res.status).toBe(204)
    // the DELETE /users/<uid>/groups call must carry groupid as form data
    // (regression: ncRequest must form-encode DELETE bodies, or the member stays)
    const remove = recorded.find(r => r.method === 'DELETE' && r.path.endsWith('/ocs/v1.php/cloud/users/70199231/groups'))
    expect(remove).toBeDefined()
    expect(remove!.form.groupid).toBe('d3decddc-bdd1-4e92-b512-9556737fbc93')
    expect([...groups.get('d3decddc-bdd1-4e92-b512-9556737fbc93')!.members]).toEqual([])
  })

  // regression test: ncRequest must form-encode DELETE bodies too, otherwise
  // Nextcloud never sees the groupid and the member silently stays
  test('authentik group membership remove via PATCH', async () => {
    resetMockState()
    await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'jdoe', displayName: 'John Doe' })
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'app-access', members: new Set(['jdoe']) })

    const res = await scim('PATCH', `/Groups/${authentikGroupUuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'remove', path: 'members', value: [{ value: 'jdoe' }] }],
    })
    expect(res.status).toBe(204)
    const remove = recorded.find(r => r.method === 'DELETE' && r.path.endsWith(`/ocs/v1.php/cloud/users/jdoe/groups`))
    expect(remove).toBeDefined()
    expect(remove!.form.groupid).toBe(authentikGroupUuid)
    expect([...groups.get(authentikGroupUuid)!.members]).toEqual([])
  })

  // captured 2026-12-09 from authentik 2026.11: rename comes as a path-less
  // replace whose value object carries displayName (+ schemas/externalId)
  test('authentik group rename via path-less replace (captured shape)', async () => {
    resetMockState()
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'nextcloud_Testgroup_Sync', members: new Set() })

    const res = await scim('PATCH', `/Groups/${authentikGroupUuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [
        {
          op: 'replace',
          value: {
            displayName: 'nextcloud_TestgroupSCIMSync',
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
            externalId: authentikGroupUuid,
          },
        },
      ],
    })
    expect(res.status).toBe(204)
    const rename = recorded.find(r => r.method === 'PUT' && r.path.endsWith(`/ocs/v1.php/cloud/groups/${authentikGroupUuid}`) && r.form.key === 'displayname')
    expect(rename).toBeDefined()
    expect(rename!.form.value).toBe('nextcloud_TestgroupSCIMSync')
    expect(groups.get(authentikGroupUuid)!.displayName).toBe('nextcloud_TestgroupSCIMSync')

    // authentik verifies the rename with a GET: the stored displayname must
    // come back, not the gid (regression: ncGroupToScim hardcoded the gid)
    const get = await scim('GET', `/Groups/${authentikGroupUuid}`)
    expect(get.status).toBe(200)
    expect(get.body.displayName).toBe('nextcloud_TestgroupSCIMSync')
  })

  // captured 2026-12-09 from authentik 2026.11: multiple single-member add
  // operations in one PATCH
  test('authentik multi-op member add in one PATCH (captured shape)', async () => {
    resetMockState()
    for (const uid of ['90000', '10000', '70199231']) {
      await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: uid, displayName: `User ${uid}` })
    }
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'nextcloud_Testgroup_Sync', members: new Set() })

    const res = await scim('PATCH', `/Groups/${authentikGroupUuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [
        { op: 'add', path: 'members', value: [{ value: '90000' }] },
        { op: 'add', path: 'members', value: [{ value: '10000' }] },
        { op: 'add', path: 'members', value: [{ value: '70199231' }] },
      ],
    })
    expect(res.status).toBe(204)
    expect([...groups.get(authentikGroupUuid)!.members].sort()).toEqual(['10000', '70199231', '90000'])
    // three separate POST /users/<uid>/groups calls
    const adds = recorded.filter(r => r.method === 'POST' && r.path.includes('/ocs/v1.php/cloud/users/') && r.path.endsWith('/groups'))
    expect(adds.length).toBe(3)
    expect(adds.every(a => a.form.groupid === authentikGroupUuid)).toBe(true)
  })

  test('authentik group rename via PATCH (UUID id)', async () => {
    resetMockState()
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'app-access', members: new Set() })

    const res = await scim('PATCH', `/Groups/${authentikGroupUuid}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', path: 'displayName', value: 'renamed-access' }],
    })
    expect(res.status).toBe(204)
    expect(groups.get(authentikGroupUuid)!.displayName).toBe('renamed-access')
  })

  test('authentik group delete', async () => {
    resetMockState()
    groups.set(authentikGroupUuid, { name: authentikGroupUuid, displayName: 'app-access', members: new Set() })

    const res = await scim('DELETE', `/Groups/${authentikGroupUuid}`)
    expect(res.status).toBe(204)
    expect(groups.has(authentikGroupUuid)).toBe(false)
  })
})
