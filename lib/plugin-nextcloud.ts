// =================================================================================
// File:    plugin-nextcloud.ts
//
// Purpose: Nextcloud SCIM Gateway Plugin
//          - Provisions users and groups to Nextcloud via OCS Provisioning API
//          - Supports Nextcloud versions 29-36
//          - Uses App-Token authentication
//          - Passwords are ignored (user_oidc handles login); emails are
//            synced for Nextcloud notifications
//
// API Documentation:
//   https://docs.nextcloud.com/server/latest/admin_manual/configuration_user/user_provisioning_api.html
//
// Notes:
//   - All OCS endpoints require the 'OCS-APIRequest: true' header
//   - Base URL: /ocs/v1.php/cloud/
//   - Authentication: Basic Auth with username:app-token
//   - POST/PUT requests use application/x-www-form-urlencoded
//   - Responses are in XML format (OCS)
// =================================================================================

// start - mandatory plugin initialization
import { ScimGateway, HelperRest } from 'scimgateway'

const scimgateway = new ScimGateway()
const helper = new HelperRest(scimgateway)
const config = scimgateway.getConfig()
scimgateway.authPassThroughAllowed = false
scimgateway.pluginAndOrFilterEnabled = false
// end - mandatory plugin initialization

type ProvisioningAction =
  | "getUser"
  | "createUser"
  | "editUser"
  | "disableUser"
  | "enableUser"
  | "deleteUser"
  | "addUserToGroup"
  | "removeUserFromGroup"
  | "promoteUserToSubadmin"
  | "demoteUserFromSubadmin"
  | "getUserSubadminGroups"
  | "resendWelcomeEmail"
  | "getGroup"
  | "createGroup"
  | "editGroup"
  | "deleteGroup"
  | "getGroupSubadmins";

const PROVISIONING_STATUS_MESSAGES: Record<
  ProvisioningAction,
  Record<number, string>
> = {
  getUser: {
    100: "successful"
  },
  createUser: {
    100: "successful",
    101: "invalid argument",
    102: "user already exists",
    103: "cannot create sub-admins for admin group",
    104: "group does not exist",
    105: "insufficient privileges for group",
    106: "no group specified (required for sub-admins)",
    107: "hint exceptions",
    108: "an email address is required, to send a password link to the user.",
    109: "sub-admin group does not exist",
    110: "required email address was not provided",
    111: "could not create non-existing user ID",
  },
  editUser: {
    100: "successful",
    101: "invalid argument",
    107: "password policy (hint exception)",
    112: "setting the password is not supported by the users backend",
    113: "editing field not allowed / field does not exist",
  },
  disableUser: {
    100: "successful",
    101: "failure",
  },
  enableUser: {
    100: "successful",
    101: "failure",
  },
  deleteUser: {
    100: "successful",
    101: "failure",
  },
  addUserToGroup: {
    100: "successful",
    101: "no group specified",
    102: "group does not exist",
    103: "user does not exist",
    104: "insufficient privileges",
    105: "failed to add user to group",
  },
  removeUserFromGroup: {
    100: "successful",
    101: "no group specified",
    102: "group does not exist",
    103: "user does not exist",
    104: "insufficient privileges",
    105: "failed to remove user from group",
  },
  promoteUserToSubadmin: {
    100: "successful",
    101: "user does not exist",
    102: "group does not exist",
    103: "unknown failure",
  },
  demoteUserFromSubadmin: {
    100: "successful",
    101: "user does not exist",
    102: "user is not a subadmin of the group / group does not exist",
    103: "unknown failure",
  },
  getUserSubadminGroups: {
    100: "successful",
    101: "user does not exist",
    102: "unknown failure",
  },
  resendWelcomeEmail: {
    100: "successful",
    101: "email address not available",
    102: "sending email failed",
  },
  getGroup: {
    100: "successful"
  },
  createGroup: {
    100: "successful",
    101: "invalid input data",
    102: "group already exists",
    103: "failed to add the group",
  },
  editGroup: {
    100: "successful",
    101: "not supported by backend",
  },
  deleteGroup: {
    100: "successful",
    101: "group does not exist",
    102: "failed to delete group",
  },
  getGroupSubadmins: {
    100: "successful",
    101: "group does not exist",
    102: "unknown failure",
  },
};

function getProvisioningStatusMessage(
  action: ProvisioningAction,
  statusCode: number,
  defaultMessage = "unknown status code"
): string {
  return PROVISIONING_STATUS_MESSAGES[action][statusCode] ?? defaultMessage;
}

// =================================================================================
// Nextcloud OCS API Helper Functions
// =================================================================================

// Normalize an OCS <element> list (single value or array) to a trimmed string array
function elementList(value: any): string[] {
  const list = Array.isArray(value) ? value : [value]
  return list.map((v: any) => String(v).trim()).filter((v: string) => v)
}

// Map an OCS failure (meta.statuscode + message) to the SCIM/HTTP status code
// used in the gateway's err.name "#<code>" convention. OCS codes are ambiguous
// across actions, so provisioningAction disambiguates the empty-message codes
// Nextcloud uses for the membership/enable/delete endpoints (verified against
// nextcloud/server provisioning_api sources v29-v32):
//   createUser 102='User already exists', 104='Group ... does not exist'
//   createGroup 102='group exists' | deleteGroup 101=missing, 102=backend refused
//   addToGroup/removeFromGroup 101=no group, 102=group missing, 103=user missing
//   setEnabled (disable/enable) 101=user missing, deleteUser 404=user missing
function ocsErrorHttpCode(provisioningAction: ProvisioningAction, statuscode: number, message: string | null): number {
  if (message) {
    if (/does not exist|could not be found|not found/i.test(message)) return 404
    if (/exists/i.test(message)) return 409
  }
  if (statuscode === 404 || statuscode === 998) return 404
  if (statuscode === 401 || statuscode === 997) return 401
  switch (provisioningAction) {
    case 'createUser':
    case 'createGroup':
      if (statuscode === 102) return 409 // already exists
      if (statuscode === 104 || statuscode === 109) return 404 // group does not exist
      return 500
    case 'deleteGroup':
      if (statuscode === 101) return 404 // group does not exist
      return 500
    case 'disableUser':
    case 'enableUser':
      if (statuscode === 101) return 404 // user does not exist (or self)
      return 500
    case 'addUserToGroup':
    case 'removeUserFromGroup':
      if (statuscode === 102 || statuscode === 103) return 404 // group/user does not exist
      if (statuscode === 104) return 403 // insufficient privileges
      return 500
    default:
      return 500
  }
}

// Error for an OCS failure, following the gateway convention of a "#<code>"
// err.name suffix that is translated into the SCIM error status. The raw OCS
// statuscode, mapped httpCode and originating provisioningAction are attached
// for handler-level idempotency (OCS codes are ambiguous across actions, e.g.
// 102 means "already exists" for createUser/createGroup but "group does not
// exist" for addUserToGroup).
function ocsError(httpCode: number, message: string, ocsStatuscode?: number, provisioningAction?: ProvisioningAction): Error {
  const err = new Error(message)
  err.name = `Error#${httpCode}`
  ;(err as any).httpCode = httpCode
  ;(err as any).ocsStatuscode = ocsStatuscode
  ;(err as any).provisioningAction = provisioningAction
  return err
}

/**
 * Parse OCS XML response to JSON
 * Nextcloud OCS responses are in XML format.
 * Uses the XML parser built into the Bun runtime (Bun.XML.parse); its output
 * shape matches fast-xml-parser's defaults (repeated children become arrays,
 * scalars stay strings). Requires the Bun runtime.
 */
function parseOcsResponse(xmlString: string): { status: string; statuscode: number; message: string | null; data: any } {
  const result: { status: string; statuscode: number; message: string | null; data: any } = {
    status: 'error',
    statuscode: 0,
    message: null,
    data: null
  }
  
  try {
    // Parse XML to a JavaScript object (Bun's native parser)
    const parsed: any = Bun.XML.parse(xmlString)
    
    scimgateway.logDebug('parseOcsResponse', `Parsed XML structure: ${JSON.stringify(parsed)}`)
    
    // Nextcloud OCS responses are wrapped in <ocs> tag
    const ocsData = parsed.ocs || parsed
    
    // Parse meta section
    if (ocsData.meta) {
      result.status = ocsData.meta.status || 'error'
      result.statuscode = parseInt(ocsData.meta.statuscode || '0', 10)
      result.message = ocsData.meta.message || null
      scimgateway.logDebug('parseOcsResponse', `Meta: status=${result.status}, statuscode=${result.statuscode}, message=${result.message}`)
    }
    
    // Parse data section
    if (ocsData.data) {
      const data = ocsData.data
      result.data = {}
      
      // Handle users list (array of elements or single user)
      if (data.users) {
        // Users can be in <element> tags or as direct child elements
        if (data.users.element) {
          const users = elementList(data.users.element)
          if (users.length > 0) {
            result.data.users = users
          }
        } else if (data.users.id) {
          // Single user with id as direct child
          result.data.users = [data.users.id]
        }
      }
      
      // Handle groups list (array of elements)
      if (data.groups && data.groups.element) {
        const groups = elementList(data.groups.element)
        if (groups.length > 0) {
          result.data.groups = groups
        }
      }
      
      // Check for single user/group details (no element wrapper)
      if (!result.data.users && !result.data.groups) {
        const obj: any = {}
        
        // Extract simple fields
        const simpleFields = ['id', 'enabled', 'displayname', 'displayName', 'display-name', 'email', 'quota', 'phone', 'address', 'website', 'twitter']
        for (const field of simpleFields) {
          // skip nested XML objects (e.g. real Nextcloud returns quota as
          // <quota><free>..</free><used>..</used>..</quota>) - String() would
          // turn them into "[object Object]"
          if (data[field] !== undefined && data[field] !== null && typeof data[field] !== 'object') {
            const value = String(data[field]).trim()
            // Convert to boolean for enabled field
            if (field === 'enabled') {
              obj[field] = value === 'true' || value === '1'
            } else {
              obj[field] = value
            }
          }
        }
        
        if (Object.keys(obj).length > 0) {
          result.data = obj
        }
      }
      
      // If data is still empty, keep it as empty object
      if (result.data === null && result.status === 'ok') {
        result.data = {}
      }
      scimgateway.logDebug('parseOcsResponse', `Parsed result: ${JSON.stringify(result)}`)
    }
  } catch (err: any) {
    scimgateway.logWarn('parseOcsResponse', `Failed to parse XML, falling back to regex: ${err.message}`)
    // Fallback to regex parsing if XML library fails
    result.status = 'error'
    result.statuscode = 0
    result.message = err.message
    result.data = null
  }
  return result
}

/**
 * Build URL-encoded form data for POST/PUT requests
 */
function buildFormData(params: Record<string, any>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    }
  }
  return parts.join('&')
}

/**
 * Get base URL for Nextcloud OCS API
 */
function getBaseUrl(baseEntity: string): string {
  const entityConfig = config.entity[baseEntity]
  if (!entityConfig || !entityConfig.connection || !entityConfig.connection.baseUrls || entityConfig.connection.baseUrls.length === 0) {
    throw new Error(`No base URL configured for baseEntity '${baseEntity}'`)
  }
  // Use first base URL and ensure it ends with /
  let baseUrl = entityConfig.connection.baseUrls[0]
  if (!baseUrl.endsWith('/')) baseUrl += '/' 
  // Remove any OCS path to ensure clean base
  baseUrl = baseUrl.replace(/ocs\/v1\.php\/cloud(\/)?/g, '')
  return baseUrl
}

/**
 * Execute a request to Nextcloud OCS API
 * Handles authentication, headers, and response parsing
 */
async function ncRequest(
  baseEntity: string,
  method: string,
  path: string,
  body: Record<string, any> | null = null,
  provisioningAction: ProvisioningAction,
  ctx?: any,
): Promise<{ statusCode: number; statusMessage: string; body: any }> {
  const action = `ncRequest[${method} ${path}]`
  scimgateway.logDebug(baseEntity, `--------------------------------------------------------`)
  scimgateway.logDebug(baseEntity, `executing ${action}`)
  
  try {
    // Get connection config
    const entityConfig = config.entity[baseEntity]
    const connection = entityConfig?.connection
    
    if (!connection) {
      throw new Error(`No connection configuration for baseEntity '${baseEntity}'`)
    }
    
    // Handle authentication - Build URL with username:password@host format
    let username: string | undefined
    let password: string | undefined
    if (connection.auth?.type === 'basic' && connection.auth.options) {
      username = connection.auth.options.username
      password = connection.auth.options.password
    }
    
    // If no credentials and no passThrough, this is an error
    if (!username && !password && !config.scimgateway?.auth?.passThrough?.enabled) {
      scimgateway.logError(baseEntity, `No authentication configured for Nextcloud API. Please configure basic auth with username and app-token.`)
      throw new Error(`No authentication configured for Nextcloud API. Please configure basic auth with username and app-token.`)
    }
    
    // Build full URL - baseUrl is now clean (without OCS path), path starts with /
    const baseUrl = getBaseUrl(baseEntity)
    
    // Build full URL - baseUrl is clean (without OCS path), path starts with /
    let fullUrl = baseUrl + 'ocs/v1.php/cloud' + path
    
    // Build headers - OCS-APIRequest is MANDATORY for all Nextcloud OCS requests
    let headers: Record<string, string> = {
      'OCS-APIRequest': 'true',
      'Accept': 'application/xml',
    }
    
    // Add Basic Auth header as fallback/alternative to URL-based auth
    // Some Nextcloud instances require Authorization header instead of URL credentials
    
    if (username && password) {
      const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
      headers['Authorization'] = authHeader
    }
    
    // Add connection headers if configured
    if (connection.options?.headers) {
      Object.assign(headers, connection.options.headers)
    }
        
    // Prepare request body
    let requestBody: Record<string, any> | string | null = body
    
    // For POST/PUT/PATCH/DELETE with body, use form-urlencoded for Nextcloud OCS API
    // (DELETE with body is used for removing a user from a group: DELETE /users/<uid>/groups)
    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
      if (!headers['Content-Type']) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
      }
      requestBody = buildFormData(body)
    } else if (body) {
      // For GET with body (shouldn't happen, but just in case)
      if (!headers['Content-Type']) {
        headers['Content-Type'] = 'application/json'
      }
      requestBody = JSON.stringify(body)
    }

    // Build request options for helper.doRequest
    let options: Record<string, any> = {
      ...connection.options,
    }
    options.headers = headers
    
    // Log the request (credentials are sent via the Authorization header, not the URL)
    scimgateway.logDebug(baseEntity, `request: ${method} ${fullUrl}`)
    if (body) {
      scimgateway.logDebug(baseEntity, `request body: ${JSON.stringify(body)}`)
    }
    
    // Use helper.doRequest
    const response = await helper.doRequest(
      baseEntity,
      method as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
      fullUrl,
      requestBody,
      ctx,
      options
    )
    
    // Parse response based on content type
    if (response.body) {
      if (typeof response.body === 'string') {
        // Check if it's XML (OCS response)
        if (response.body.includes('<?xml') || response.body.includes('<ocs>')) {
          const parsed = parseOcsResponse(response.body)
          
          // OCS v1 failures arrive as HTTP 200 with meta.statuscode, or as HTTP >= 400.
          // Throw in both cases so handlers only ever see successful responses.
          // Note: OCS 101 is a failure for most actions (e.g. deleteGroup missing),
          // which the old carve-out silently swallowed.
          if (response.statusCode >= 400 || (parsed.status !== 'ok' && parsed.statuscode !== 100)) {
            const httpCode = ocsErrorHttpCode(provisioningAction, parsed.statuscode, parsed.message)
            const statusHint = getProvisioningStatusMessage(provisioningAction, parsed.statuscode, '')
            const errorMsg = parsed.message || `OCS error: ${parsed.status} (${parsed.statuscode})` + (statusHint ? ` -- ${statusHint}` : '')
            scimgateway.logError(baseEntity, `${action} OCS error: ${errorMsg}`)
            throw ocsError(httpCode, errorMsg, parsed.statuscode, provisioningAction)
          }
          
          scimgateway.logDebug(baseEntity, `parsed response: ${JSON.stringify(parsed)}`)
          return {
            statusCode: response.statusCode,
            statusMessage: response.statusMessage,
            body: parsed.data !== null && parsed.data !== undefined ? parsed.data : parsed
          }
        }
      }
    }
    
    if (response.statusCode >= 400) {
      // Non-XML error response (e.g. reverse proxy or maintenance page)
      const msg = (response.body && typeof response.body === 'object' && response.body.message) || response.statusMessage || `HTTP ${response.statusCode}`
      scimgateway.logError(baseEntity, `${action} error: ${msg}`)
      throw ocsError(response.statusCode >= 500 ? 500 : response.statusCode, msg)
    }
    
    return {
      statusCode: response.statusCode,
      statusMessage: response.statusMessage,
      body: response.body ?? null
    }
    
  } catch (err: any) {
    scimgateway.logError(baseEntity, `${action} error: ${err.message}`)
    if (err?.httpCode !== undefined) throw err // already classified (ocsError)
    // HelperRest.doRequest throws Error(JSON.stringify({statusCode, statusMessage, body}))
    // for HTTP > 399, so endpoint errors are classified here from the OCS meta
    // inside the response body (HTTP 200 + failure meta is classified above).
    let helperResult: any = null
    try { helperResult = JSON.parse(err.message) } catch (e) { void 0 }
    if (helperResult && helperResult.statusCode !== undefined) {
      const xml = typeof helperResult.body === 'string' && (helperResult.body.includes('<?xml') || helperResult.body.includes('<ocs>')) ? helperResult.body : null
      if (xml) {
        const parsed = parseOcsResponse(xml)
        const httpCode = ocsErrorHttpCode(provisioningAction, parsed.statuscode, parsed.message)
        const statusHint = getProvisioningStatusMessage(provisioningAction, parsed.statuscode, '')
        const errorMsg = parsed.message || `OCS error: ${parsed.status} (${parsed.statuscode})` + (statusHint ? ` -- ${statusHint}` : '')
        throw ocsError(httpCode, errorMsg, parsed.statuscode, provisioningAction)
      }
      throw ocsError(helperResult.statusCode >= 500 ? 500 : helperResult.statusCode, helperResult.statusMessage || `HTTP ${helperResult.statusCode}`)
    }
    throw new Error(`${action} error: ${err.message}`)
  }
}

// Extract the preferred email from a SCIM emails attribute. Handles:
// - plain string
// - SCIM array [{ value, primary, type }, ...]
// - gateway type-converted object { work: { value }, undefined: { value }, ... }
//   (convertedScim turns multivalue arrays into this shape before createUser/modifyUser)
function extractScimEmail(emails: any): string | undefined {
  if (!emails) return undefined
  if (typeof emails === 'string' && emails.trim()) return emails.trim()
  const candidates: any[] = Array.isArray(emails)
    ? emails
    : typeof emails === 'object' ? Object.values(emails) : []
  const usable = candidates.filter((e: any) => typeof e?.value === 'string' && e.value.trim())
  const chosen = usable.find((e: any) => e.primary) || usable.find((e: any) => e.type === 'work') || usable[0]
  return chosen ? chosen.value.trim() : undefined
}

// Run an async mapper over items with bounded concurrency (batches of 10).
// OCS v1 has no batch endpoints, so a SCIM list request costs one detail
// request per resource; batching keeps the request burst small enough not
// to starve the Nextcloud PHP worker pool.
const REQUEST_BATCH_SIZE = 10

async function mapBounded<T, R>(items: T[], mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += REQUEST_BATCH_SIZE) {
    results.push(...await Promise.all(items.slice(i, i + REQUEST_BATCH_SIZE).map(mapper)))
  }
  return results
}

// Fetch details for a list of Nextcloud usernames with bounded concurrency
async function fetchUserDetails(baseEntity: string, usernames: string[], ctx?: any): Promise<any[]> {
  return mapBounded(usernames, async (username: string) => {
    const userResponse = await ncRequest(baseEntity, 'GET', `/users/${encodeURIComponent(username)}`, null, "getUser", ctx)
    return userResponse.body
  })
}

// Detail attributes that hydrating a user (GET /users/<uid>) provides. When
// the IdP restricted the SCIM attributes list and none of these are among
// them, listing the userids is enough and the per-user detail requests are
// skipped entirely. An empty attributes list means "no restriction", so
// details are always fetched then (the gateway also uses [] internally).
const DETAIL_ATTRIBUTES = ['active', 'displayName', 'name', 'emails', 'email', 'quota']

function needsUserDetails(attributes: string[]): boolean {
  return attributes.length === 0 || attributes.some(a => DETAIL_ATTRIBUTES.includes(a))
}

// Resolve a list of Nextcloud userids to user objects, hydrating details
// only when the requested SCIM attributes need them
async function resolveNcUsers(baseEntity: string, userids: string[], attributes: string[], ctx?: any): Promise<any[]> {
  if (!needsUserDetails(attributes)) return userids.map((userid: string) => ({ id: userid }))
  return fetchUserDetails(baseEntity, userids, ctx)
}

// Fetch the group id list for a path (plain list or search result)
async function fetchGroupIds(baseEntity: string, path: string, ctx?: any): Promise<string[]> {
  const response = await ncRequest(baseEntity, 'GET', path, null, "getGroup", ctx)
  return response.body && response.body.groups ? response.body.groups : []
}

// Apply SCIM pagination to a handler result in place
function applyPagination(ret: any, resources: any[], totalResults: number | null, startIndex: number, count: number): void {
  if (totalResults !== null) {
    ret.totalResults = totalResults
    ret.Resources = resources.slice(startIndex - 1, startIndex - 1 + count)
    ret.startIndex = startIndex
  } else {
    ret.totalResults = resources.length
    ret.Resources = resources.slice(0, count)
    ret.startIndex = 1
  }
}

// Add a user to a Nextcloud group (OCS: POST /users/<uid>/groups with form field groupid)
async function addNcGroupMember(baseEntity: string, groupId: string, userId: string, ctx?: any): Promise<void> {
  await ncRequest(baseEntity, 'POST', `/users/${encodeURIComponent(userId)}/groups`, {
    groupid: groupId
  }, "addUserToGroup", ctx)
}

// Remove a user from a Nextcloud group (OCS: DELETE /users/<uid>/groups with form field groupid)
async function removeNcGroupMember(baseEntity: string, groupId: string, userId: string, ctx?: any): Promise<void> {
  await ncRequest(baseEntity, 'DELETE', `/users/${encodeURIComponent(userId)}/groups`, {
    groupid: groupId
  }, "removeUserFromGroup", ctx)
}

// =================================================================================
// Helper: Convert Nextcloud user data to SCIM format
// =================================================================================
function ncUserToScim(ncUser: any, baseEntity: string): any {
  const scimUser: any = {
    id: ncUser.id || ncUser.userid,
    userName: ncUser.id || ncUser.userid,
  }
  // Only report active when the endpoint told us (details were hydrated);
  // a minimal userid-only resource must not claim active=true for a user
  // whose enabled state was never fetched
  if (ncUser.enabled !== undefined) {
    scimUser.active = ncUser.enabled !== false
  }
  
  // Map displayName
  if (ncUser.displayname) {
    scimUser.displayName = ncUser.displayname
    // Also set name.formatted for compatibility
    scimUser.name = {
      formatted: ncUser.displayname
    }
  }
  
  // Map email back to SCIM (Nextcloud returns it as 'email').
  // 'emails' is the standard form; 'email' is echoed so the gateway's PUT
  // diff (deltaObj) matches IdPs that send the singular attribute.
  if (typeof ncUser.email === 'string' && ncUser.email.trim()) {
    scimUser.emails = [{ value: ncUser.email.trim(), primary: true }]
    scimUser.email = ncUser.email.trim()
  }
  
  // Map groups if available
  if (ncUser.groups && Array.isArray(ncUser.groups)) {
    scimUser.groups = ncUser.groups.map((groupId: string) => ({
      value: groupId,
      display: groupId
    }))
  }
  
  // Map quota if available
  if (ncUser.quota) {
    scimUser.quota = ncUser.quota
  }
  
  scimgateway.logDebug(baseEntity, `ncUserToScim: converted ${JSON.stringify(ncUser)} -> ${JSON.stringify(scimUser)}`)
  return scimUser
}

function ncGroupToScim(groupId: string, members?: string[], displayname?: string): any {
  const scimGroup: any = {
    id: groupId,
    // Nextcloud (with group rename support) stores a displayname next to the
    // gid; fall back to the gid when the endpoint does not return one
    displayName: displayname || groupId,
    externalId: groupId
  }
  
  if (members && Array.isArray(members)) {
    scimGroup.members = members.map((userId: string) => ({
      value: userId
    }))
  }
  
  return scimGroup
}

// =================================================================================
// Helper: Convert SCIM user to Nextcloud format
// =================================================================================
function scimToNcUser(scimUser: any, baseEntity: string): Record<string, any> {
  const ncUser: Record<string, any> = {}
  
  // userName or externalId -> userid (priority: userName > externalId > id)
  if (scimUser.userName) {
    ncUser.userid = scimUser.userName
  } else if (scimUser.externalId) {
    ncUser.userid = scimUser.externalId
  } else if (scimUser.id) {
    ncUser.userid = scimUser.id
  } else {
    throw new Error(`No userName, externalId, or id provided for user creation`)
  }
  
  // Validate userid - Nextcloud has restrictions on usernames
  // They must be alphanumeric with some special characters, no spaces
  if (!/^[a-zA-Z0-9_.@-]+$/.test(ncUser.userid)) {
    scimgateway.logWarn(baseEntity, `scimToNcUser: userid '${ncUser.userid}' may contain invalid characters for Nextcloud`)
  }
  
  // displayName - Nextcloud uses this for the user's full name
  if (scimUser.displayName) {
    ncUser.displayName = scimUser.displayName
  } else if (scimUser.name?.formatted) {
    ncUser.displayName = scimUser.name.formatted
  } else if (scimUser.name?.givenName || scimUser.name?.familyName) {
    // Build displayName from givenName and familyName
    const parts = []
    if (scimUser.name.givenName) parts.push(scimUser.name.givenName)
    if (scimUser.name.familyName) parts.push(scimUser.name.familyName)
    if (parts.length > 0) {
      ncUser.displayName = parts.join(' ')
    }
  }
  
  // active -> enabled
  // Note: Nextcloud uses 'enabled' (true/false) while SCIM uses 'active' (true/false)
  if (scimUser.active !== undefined) {
    ncUser.enabled = scimUser.active
  }
  
  // email - used by Nextcloud for notifications (shares, activity, Talk/Calendar
  // invites). Not used for authentication (user_oidc handles login), so storing
  // the real address is safe and required for mail delivery.
  // Accepts standard SCIM emails[] and the singular 'email' string that some
  // IdPs (e.g. customized Authentik property mappings) send instead.
  const scimEmail = extractScimEmail(scimUser.emails) ?? extractScimEmail(scimUser.email)
  if (scimEmail) {
    ncUser.email = scimEmail
  }
  
  // Extract groups from SCIM
  if (scimUser.groups && Array.isArray(scimUser.groups)) {
    ncUser.groups = scimUser.groups
      .filter((g: any) => g && g.value)
      .map((g: any) => g.value)
  }
  
  scimgateway.logDebug(baseEntity, `scimToNcUser: converted userName=${scimUser.userName} -> userid=${ncUser.userid}`)
  return ncUser
}


// createRandomPassword generates a random password containing lower, upper,
// numeric and special characters. Local copy of the gateway-internal helper
// in scimgateway/lib/utils.ts of the same name, which is not re-exported
// through the package index.
const createRandomPassword = function (len: number, ...set: string[]) {
  const gen = (min: number, max: number) => max++ && [...Array(max - min)].map((s, i) => String.fromCharCode(min + i))
  const sets = {
    num: gen(48, 57),
    alphaLower: gen(97, 122),
    alphaUpper: gen(65, 90),
    special: [...'~!@#$%^&*()_+-=[]{}|;:\'",./<>?'],
  }
  function* iter(len: number, set: any) {
    if (set.length < 1) { set = Object.values(sets).flat() }
    for (let i = 0; i < len; i++) { yield set[Math.random() * set.length | 0] }
  }
  let res
  if (len > 3 && set.length === 0) { // ensure all variants are included: lower, upper, numeric and special
    res = Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(len, set)
    let pos = Math.random() * len | 0
    if (pos > len - 4) pos = len - 4
    res = res.split('')
    res.splice(pos, 1, Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(1, sets.num))
    res.splice(pos + 1, 1, Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(1, sets.alphaUpper))
    res.splice(pos + 2, 1, Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(1, sets.special))
    res.splice(pos + 3, 1, Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(1, sets.alphaLower))
    res = res.join('')
  } else {
    res = Object.assign((len: number, set: any) => [...iter(len, set.flat())].join(''), sets)(len, set)
  }
  return res
}

// =================================================================================
// SCIM Methods Implementation
// =================================================================================

// =================================================
// getUsers
// =================================================
scimgateway.getUsers = async (baseEntity: string, getObj: Record<string, any>, attributes: string[], ctx: undefined | Record<string, any>) => {
  const action = 'getUsers'
  scimgateway.logDebug(baseEntity, `handling ${action} getObj=${getObj ? JSON.stringify(getObj) : ''} attributes=${attributes} passThrough=${ctx ? 'true' : 'false'}`)

  const ret: any = {
    Resources: [],
    totalResults: null,
  }

  const targetStartIndex = getObj.startIndex || 1
  const targetCount = getObj.count || 200

  try {
    // Handle filtering
    let path = '/users'
    let ncUsers: any[] = []
    let totalResults: number | null = null

    // Check if we need to get a specific user
    if (getObj.operator) {
      if (getObj.operator === 'eq' && ['id', 'userName', 'externalId'].includes(getObj.attribute)) {
        // Get single user by userid
        const userid = getObj.value
        path = `/users/${encodeURIComponent(userid)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
        if (response.body) {
          ncUsers = [response.body]
        } else {
          ncUsers = []
        }
        totalResults = ncUsers.length
      } else if (getObj.operator === 'eq' && getObj.attribute === 'group.value') {
        // Get users by group membership
        const groupId = getObj.value
        path = `/groups/${encodeURIComponent(groupId)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
        if (response.body && response.body.users) {
          ncUsers = await resolveNcUsers(baseEntity, response.body.users, attributes, ctx)
        }
        totalResults = ncUsers.length
      } else {
        // Simple filtering - Nextcloud search
        path = `/users?search=${encodeURIComponent(getObj.value)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
        if (response.body && response.body.users) {
          ncUsers = await resolveNcUsers(baseEntity, response.body.users, attributes, ctx)
        }
        totalResults = ncUsers.length
      }
    } else if (getObj.rawFilter) {
      // Advanced filtering - not fully supported by Nextcloud API
      // We'll try to handle basic cases
      scimgateway.logWarn(baseEntity, `${action}: advanced filtering not fully supported: ${getObj.rawFilter}`)
      path = '/users'

      const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
      if (response.body && response.body.users) {
        ncUsers = await resolveNcUsers(baseEntity, response.body.users, attributes, ctx)
      }
      totalResults = ncUsers.length
    } else {
      // Get all users
      path = '/users'

      const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
      if (response.body && response.body.users) {
        ncUsers = await resolveNcUsers(baseEntity, response.body.users, attributes, ctx)
      }
      totalResults = ncUsers.length
    }
    
    if (getObj.and || getObj.or) {
      scimgateway.logWarn(baseEntity, `${action}: and/or filter not implemented, only first filter applied`)
    }

    // Convert Nextcloud users to SCIM format
    const scimUsers = ncUsers.map(ncUser => ncUserToScim(ncUser, baseEntity))
    
    // Apply pagination
    applyPagination(ret, scimUsers, totalResults, targetStartIndex, targetCount)

    scimgateway.logDebug(baseEntity, `handling ${action} ret=${JSON.stringify(ret)}`)
    return ret
    
  } catch (err: any) {
    if (err?.httpCode !== undefined) throw err // already classified by ncRequest
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// createUser
// =================================================
scimgateway.createUser = async (baseEntity: string, userObj: Record<string, any>,  ctx: undefined | Record<string, any>) => {
  const action = 'createUser'
  scimgateway.logDebug(baseEntity, `handling ${action} userObj=${JSON.stringify(userObj)} passThrough=${ctx ? 'true' : 'false'}`)

  let userid = '' // hoisted for the catch block (idempotency logging)

  try {
    // Convert SCIM user to Nextcloud format
    const ncUser = scimToNcUser(userObj, baseEntity)
    userid = ncUser.userid
    
    // Prepare request body for Nextcloud
    // Required: userid
    // Optional: displayName, groups, email, password
    const body: Record<string, any> = {
      userid: ncUser.userid
    }
    
    if (ncUser.displayName) {
      body.displayName = ncUser.displayName
    }
    
    // Nextcloud OCS API behavior:
    // - If password is provided and not empty: user is created with that password
    // - If password is empty: Nextcloud sends a welcome email (requires email to be set)
    // - If both password and email are empty: user creation may fail
    //
    // Since we ignore emails and passwords (handled by user_oidc plugin),
    // we need to provide a dummy password to avoid the welcome email requirement.
    // The password will be ignored since user_oidc handles authentication.
    //
    // We generate a random password that will never be used.

    body.password = createRandomPassword(32)

    
    // Provide the real SCIM email so Nextcloud can deliver notifications
    // (shares, activity, Talk/Calendar invites). The dummy address is only a
    // last-resort fallback for IdPs that send no email at all: Nextcloud does
    // not strictly require one here because we set a password, but some
    // instances are configured to expect an address on create.
    // user_oidc handles authentication, not mail delivery, so this does not
    // interfere with login.
    body.email = ncUser.email || `${ncUser.userid}@scim-provisioning.invalid`
    
    // Add groups if provided
    if (ncUser.groups && ncUser.groups.length > 0) {
      body.groups = ncUser.groups
    }
    
    scimgateway.logDebug(baseEntity, `${action}: creating user with body=${JSON.stringify(body)}`)
    
    await ncRequest(baseEntity, 'POST', '/users', body, "createUser", ctx)
    
    scimgateway.logInfo(baseEntity, `${action}: successfully created user ${ncUser.userid}`)
    return null
    
  } catch (err: any) {
    // OCS 102 "User already exists" (createUser action) - idempotent success
    // for provisioning retries (IdPs re-send creates). The action check keeps
    // the same raw code from other actions from being swallowed.
    if (err?.ocsStatuscode === 102 && err?.provisioningAction === 'createUser') {
      scimgateway.logWarn(baseEntity, `${action}: user ${userid} already exists, treating as success`)
      return null
    }
    throw err
  }
}

// =================================================
// deleteUser
// =================================================
scimgateway.deleteUser = async (baseEntity: string, id: string,  ctx: undefined | Record<string, any>) => {
  const action = 'deleteUser'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // IMPLEMENTATION OF METHOD 1: Deactivate user instead of deleting
    // This prevents data loss and allows for user reactivation
    // Nextcloud OCS API: PUT /ocs/v1.php/cloud/users/{userid} with enabled=false
    
    await ncRequest(baseEntity, 'PUT', `/users/${encodeURIComponent(id)}/disable`, {}, "disableUser", ctx)
    
    scimgateway.logInfo(baseEntity, `${action}: successfully DEACTIVATED (not deleted) user ${id}`)
    return null
    
  } catch (err: any) {
    // Nextcloud reports a missing user on disable as OCS 101 (empty message,
    // setEnabled) or 404 depending on version - idempotent success either way
    if (err?.httpCode === 404 || err?.ocsStatuscode === 101) {
      scimgateway.logWarn(baseEntity, `${action}: user ${id} does not exist, treating as success`)
      return null
    }
    throw err
  }
}

// =================================================
// modifyUser
// =================================================
scimgateway.modifyUser = async (baseEntity: string, id: string, attrObj: Record<string, any>,  ctx: undefined | Record<string, any>) => {
  const action = 'modifyUser'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} attrObj=${JSON.stringify(attrObj)} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // Convert SCIM modifications to Nextcloud format
    const ncUpdates: Record<string, any> = {}
    
    // Handle displayName
    if (attrObj.displayName !== undefined) {
      ncUpdates.displayname = attrObj.displayName
    }
    
    // Handle email (standard SCIM array, singular string as sent by e.g.
    // customized Authentik mappings, or gateway type-converted object)
    const scimEmail = extractScimEmail(attrObj.emails) ?? extractScimEmail(attrObj.email)
    if (scimEmail) {
      ncUpdates.email = scimEmail
    }
    
    // Handle active status (enable/disable)
    if (attrObj.active !== undefined) {
      if (attrObj.active) {
        // Enable user
        await ncRequest(baseEntity, 'PUT', `/users/${encodeURIComponent(id)}/enable`, null, "enableUser", ctx)
      } else {
        // Disable user
        await ncRequest(baseEntity, 'PUT', `/users/${encodeURIComponent(id)}/disable`, null, "disableUser", ctx)
      }
    }
    
    // Handle other attributes using the generic update endpoint
    if (Object.keys(ncUpdates).length > 0) {
      // Nextcloud uses key/value pairs for user attribute updates
      for (const [key, value] of Object.entries(ncUpdates)) {
        const body = { key, value: String(value) }
        const ret = await ncRequest(baseEntity, 'PUT', `/users/${encodeURIComponent(id)}`, body, "editUser", ctx)
      }
    }
    
    // Handle group membership changes
    if (attrObj.groups) {
      // This is complex - groups are managed separately in Nextcloud
      // We'll need to get current groups and compare
      scimgateway.logWarn(baseEntity, `${action}: group membership changes via modifyUser not yet implemented`)
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully modified user ${id}`)
    return null
    
  } catch (err: any) {
    if (err?.httpCode !== undefined) throw err // already classified by ncRequest
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// getGroups
// =================================================
scimgateway.getGroups = async (baseEntity: string, getObj: Record<string, any>, attributes: string[],  ctx: undefined | Record<string, any>) => {
  const action = 'getGroups'
  scimgateway.logDebug(baseEntity, `handling ${action} getObj=${getObj ? JSON.stringify(getObj) : ''} attributes=${attributes} passThrough=${ctx ? 'true' : 'false'}`)

  const ret: any = {
    Resources: [],
    totalResults: null,
  }

  const targetStartIndex = getObj.startIndex || 1
  const targetCount = getObj.count || 200

  try {
    let path = '/groups'
    let ncGroups: string[] = []
    let totalResults: number | null = null
    
    // Check if we need to get a specific group
    if (getObj.operator) {
      if (getObj.operator === 'eq' && ['id', 'displayName', 'externalId'].includes(getObj.attribute)) {
        // Get single group by groupid
        const groupId = getObj.value
        path = `/groups?search=${encodeURIComponent(groupId)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getGroup", ctx)
        if (response.body && response.body.users !== undefined) {
          // This is a group with members
          ncGroups = [groupId]
        } else if (response.body && response.body.groups && response.body.groups.includes(groupId)) {
          ncGroups = [groupId]
        } else {
          ncGroups = []
        }
        totalResults = ncGroups.length
      } else if (getObj.operator === 'eq' && getObj.attribute === 'members.value') {
        // Get groups where user is a member
        const userId = getObj.value
        
        // First, get all groups
        ncGroups = await fetchGroupIds(baseEntity, '/groups', ctx)
        
        // Filter groups where user is a member (bounded-concurrency lookups)
        const groupsWithUser: string[] = []
        await mapBounded(ncGroups, async (groupId: string) => {
          const groupResponse = await ncRequest(baseEntity, 'GET', `/groups/${encodeURIComponent(groupId)}`, null, "getGroup", ctx)
          if (groupResponse.body && groupResponse.body.users && groupResponse.body.users.includes(userId)) {
            groupsWithUser.push(groupId)
          }
        })
        ncGroups = groupsWithUser
        totalResults = ncGroups.length
      } else {
        // Simple filtering
        path = `/groups?search=${encodeURIComponent(getObj.value)}`

        ncGroups = await fetchGroupIds(baseEntity, path, ctx)
        totalResults = ncGroups.length
      }
    } else if (getObj.rawFilter) {
      scimgateway.logWarn(baseEntity, `${action}: advanced filtering not fully supported: ${getObj.rawFilter}`)
      path = '/groups'

      ncGroups = await fetchGroupIds(baseEntity, path, ctx)
      totalResults = ncGroups.length
    } else {
      // Get all groups
      path = '/groups'

      ncGroups = await fetchGroupIds(baseEntity, path, ctx)
      totalResults = ncGroups.length
    }
    
    if (getObj.and || getObj.or) {
      scimgateway.logWarn(baseEntity, `${action}: and/or filter not implemented, only first filter applied`)
    }

    // Convert Nextcloud groups to SCIM format
    // Get members for each group if needed (bounded-concurrency lookups)
    const scimGroups: any[] = await mapBounded(ncGroups, async (groupId: string) => {
      let members: string[] = []
      let displayname: string | undefined

      // Fetch group details when members are requested, or for a unique
      // lookup (single group), so the stored displayname can be reported
      if (ncGroups.length === 1 || (attributes && (attributes.includes('members') || attributes.includes('members.value')))) {
        const groupResponse = await ncRequest(baseEntity, 'GET', `/groups/${encodeURIComponent(groupId)}`, null, "getGroup", ctx)
        if (groupResponse.body) {
          if (groupResponse.body.users) {
            members = groupResponse.body.users
          }
          if (typeof groupResponse.body.displayname === 'string') {
            displayname = groupResponse.body.displayname
          } else if (typeof groupResponse.body.displayName === 'string') {
            displayname = groupResponse.body.displayName
          }
        }
      }

      return ncGroupToScim(groupId, members, displayname)
    })
    
    // Apply pagination
    applyPagination(ret, scimGroups, totalResults, targetStartIndex, targetCount)

    scimgateway.logDebug(baseEntity, `handling ${action} ret=${JSON.stringify(ret)}`)
    return ret
    
  } catch (err: any) {
    if (err?.httpCode !== undefined) throw err // already classified by ncRequest
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// createGroup
// =================================================
scimgateway.createGroup = async (baseEntity: string, groupObj: Record<string, any>, ctx: undefined | Record<string, any>) => {
  const action = 'createGroup'
  scimgateway.logDebug(baseEntity, `handling ${action} groupObj=${JSON.stringify(groupObj)} passThrough=${ctx ? 'true' : 'false'}`)

  let groupId = '' // hoisted for the catch block (idempotency logging)

  try {
    // Get group ID from displayName or externalId
    groupId = groupObj.externalId

    const displayName = groupObj.displayName
    
    if (!groupId || !displayName) {
      throw new Error(`${action}: no displayName and  externalId provided for group creation`)
    }
    
    // Create the group
    const body = { groupid: groupId }
    await ncRequest(baseEntity, 'POST', '/groups', body, "createGroup", ctx)

    // Set the display name (Nextcloud stores it next to the gid). The group
    // exists at this point, so a failed rename must not fail the create -
    // ncGroupToScim falls back to the gid as displayName.
    try {
      await scimgateway.modifyGroup(baseEntity, groupId, { displayName: displayName }, ctx)
    } catch (renameErr: any) {
      scimgateway.logWarn(baseEntity, `${action}: setting displayName on group ${groupId} failed: ${renameErr.message}`)
    }
    
    // Add members if provided
    if (groupObj.members && Array.isArray(groupObj.members)) {
      for (const member of groupObj.members) {
        if (member.value && member.operation !== 'delete') {
          await addNcGroupMember(baseEntity, groupId, member.value, ctx)
        }
      }
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully created group ${groupId}`)
    return {id: groupId}
    
  } catch (err: any) {
    // OCS 102 "group exists" (createGroup action) - idempotent success for
    // provisioning retries. The action check is essential: addUserToGroup
    // uses the same raw code 102 for "group does not exist", which must
    // surface as an error instead of being swallowed here.
    if (err?.ocsStatuscode === 102 && err?.provisioningAction === 'createGroup') {
      scimgateway.logWarn(baseEntity, `${action}: group ${groupId} already exists, treating as success`)
      return null
    }
    throw err
  }
}

// =================================================
// deleteGroup
// =================================================
scimgateway.deleteGroup = async (baseEntity: string, id: string,  ctx: undefined | Record<string, any>) => {
  const action = 'deleteGroup'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    await ncRequest(baseEntity, 'DELETE', `/groups/${encodeURIComponent(id)}`, null, "deleteGroup", ctx)
    
    scimgateway.logInfo(baseEntity, `${action}: successfully deleted group ${id}`)
    return null
    
  } catch (err: any) {
    if (err?.httpCode === 404) {
      // Nextcloud OCS 101 (empty message) for a missing group - idempotent success
      scimgateway.logWarn(baseEntity, `${action}: group ${id} does not exist, treating as success`)
      return null
    }
    throw err
  }
}

// =================================================
// modifyGroup
// =================================================
scimgateway.modifyGroup = async (baseEntity: string, id: string, attrObj: Record<string, any>,  ctx: undefined | Record<string, any>) => {
  const action = 'modifyGroup'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} attrObj=${JSON.stringify(attrObj)} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // Check if id is a UUID:
    const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)
    // Handle displayName change
    if (!attrObj.displayName || !isUUID) {
      // Nextcloud doesn't support renaming groups via API in all versions
      // We need to create a new group and move members
      // This is complex and may not be supported - we'll skip for now
      scimgateway.logWarn(baseEntity, `${action}: renaming groups is not supported for non UUIDs or when no displayName is given. ID: ${id} displayName: ${attrObj.displayName}`)
    }
    else
    {
      await ncRequest(baseEntity, 'PUT', `/groups/${encodeURIComponent(id)}`, {
        key: 'displayname', value: attrObj.displayName
      }, "editGroup", ctx)
    }
    // Handle members
    if (attrObj.members && Array.isArray(attrObj.members)) {
      for (const member of attrObj.members) {
        if (member.value) {
          if (member.operation === 'delete') {
            await removeNcGroupMember(baseEntity, id, member.value, ctx)
          } else {
            await addNcGroupMember(baseEntity, id, member.value, ctx)
          }
        }
      }
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully modified group ${id}`)
    return null
    
  } catch (err: any) {
    if (err?.httpCode !== undefined) throw err // already classified by ncRequest
    throw new Error(`${action} error: ${err.message}`)
  }
}
