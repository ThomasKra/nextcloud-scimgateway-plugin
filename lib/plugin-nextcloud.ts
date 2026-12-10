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

// =================================================================================
// XML Parser Library - using fast-xml-parser (downloaded from unpkg.com)
// =================================================================================

const { XMLParser } = require('./fast-xml-parser.js');
const parser = new XMLParser();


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

/**
 * Parse OCS XML response to JSON
 * Nextcloud OCS responses are in XML format.
 * Uses fast-xml-parser library for robust XML parsing.
 */
function parseOcsResponse(xmlString: string): { status: string; statuscode: number; message: string | null; data: any } {
  const result: { status: string; statuscode: number; message: string | null; data: any } = {
    status: 'error',
    statuscode: 0,
    message: null,
    data: null
  }
  
  try {
    // Parse XML to JavaScript object using fast-xml-parser
    const parsed = parser.parse(xmlString);
    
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
          const users = Array.isArray(data.users.element) 
            ? data.users.element.map((u: any) => String(u).trim()).filter((u: string) => u) 
            : [String(data.users.element).trim()]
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
        const groups = Array.isArray(data.groups.element) 
          ? data.groups.element.map((g: any) => String(g).trim()).filter((g: string) => g) 
          : [String(data.groups.element).trim()]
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
        
        // Extract groups for a user
        if (data.groups && data.groups.element) {
          const userGroups = Array.isArray(data.groups.element) 
            ? data.groups.element.map((g: any) => String(g).trim()).filter((g: string) => g) 
            : [String(data.groups.element).trim()]
          if (userGroups.length > 0) {
            obj.groups = userGroups
          }
        }
        
        // Extract users for a group
        if (data.users && data.users.element) {
          const groupUsers = Array.isArray(data.users.element) 
            ? data.users.element.map((u: any) => String(u).trim()).filter((u: string) => u) 
            : [String(data.users.element).trim()]
          if (groupUsers.length > 0) {
            obj.users = groupUsers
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
    
    // Add authentication to URL if credentials are available
    let fullUrl = baseUrl
    /* if (username && password) {
      // Insert username:password@ before the host
      fullUrl = baseUrl.replace(/^(https?:\/\/)/, `$1${username}:${password}@`)
    } */
    fullUrl += 'ocs/v1.php/cloud' + path
    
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
    
    // Log URL without credentials for security
    const safeUrl = fullUrl.replace(/:\/[^@]+@/, ':****:****@')
    scimgateway.logDebug(baseEntity, `request: ${method} ${safeUrl}`)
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
          
          // Check for OCS errors
          // Nextcloud OCS status codes:
          // 100 = ok/success, 101 = created, 999 = error
          // The actual HTTP status code is what matters
          if (response.statusCode >= 400) {
            const errorMsg = parsed.message || `OCS error: ${parsed.status} (${parsed.statuscode})`
            scimgateway.logError(baseEntity, `${action} OCS error: ${errorMsg}`)
            throw new Error(errorMsg)
          }
          
          // For successful responses (2xx), check OCS status
          if (response.statusCode >= 200 && response.statusCode < 300) {
            if (parsed.status !== 'ok' && parsed.statuscode !== 100 && parsed.statuscode !== 101) {
              // Nextcloud returns statuscode 101 for "created" and 100 for "ok"
              // But also uses 101 for "user already exists" in some cases
              // So we need to be careful
              if (parsed.statuscode >= 200 || (parsed.status !== 'ok' && !parsed.message?.includes('created'))) {
                const errorMsg = parsed.message || `OCS status error: ${parsed.status} (${parsed.statuscode}) -- ${getProvisioningStatusMessage(provisioningAction, parsed.statuscode)}`
                scimgateway.logError(baseEntity, `${action} OCS status error: ${errorMsg}`)
                throw new Error(errorMsg)
              }
            }
          }
          
          scimgateway.logDebug(baseEntity, `parsed response: ${JSON.stringify(parsed)}`)
          return {
            statusCode: response.statusCode,
            statusMessage: response.statusMessage,
            body: parsed.data !== null && parsed.data !== undefined ? parsed.data : parsed
          }
        }
        
        // If not XML, return as-is (shouldn't happen with Nextcloud OCS)
        return {
          statusCode: response.statusCode,
          statusMessage: response.statusMessage,
          body: response.body
        }
      }
      
      // If body is already parsed (object)
      return {
        statusCode: response.statusCode,
        statusMessage: response.statusMessage,
        body: response.body
      }
    }
    
    return {
      statusCode: response.statusCode,
      statusMessage: response.statusMessage,
      body: null
    }
    
  } catch (err: any) {
    scimgateway.logError(baseEntity, `${action} error: ${err.message}`)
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

// =================================================================================
// Helper: Convert Nextcloud user data to SCIM format
// =================================================================================
function ncUserToScim(ncUser: any, baseEntity: string): any {
  const scimUser: any = {
    id: ncUser.id || ncUser.userid,
    userName: ncUser.id || ncUser.userid,
    active: ncUser.enabled !== false,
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
          // Get each user's details
          const userPromises = response.body.users.map(async (username: string) => {
            const userResponse = await ncRequest(baseEntity, 'GET', `/users/${encodeURIComponent(username)}`, null, "getUser", ctx)
            return userResponse.body
          })
          ncUsers = await Promise.all(userPromises)
        }
        totalResults = ncUsers.length
      } else {
        // Simple filtering - Nextcloud search
        path = `/users?search=${encodeURIComponent(getObj.value)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
        if (response.body && response.body.users) {
          // Get details for each matching user
          const userPromises = response.body.users.map(async (username: string) => {
            const userResponse = await ncRequest(baseEntity, 'GET', `/users/${encodeURIComponent(username)}`, null, "getUser", ctx)
            return userResponse.body
          })
          ncUsers = await Promise.all(userPromises)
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
        const userPromises = response.body.users.map(async (username: string) => {
          const userResponse = await ncRequest(baseEntity, 'GET', `/users/${encodeURIComponent(username)}`, null, "getUser", ctx)
          return userResponse.body
        })
        ncUsers = await Promise.all(userPromises)
      }
      totalResults = ncUsers.length
    } else {
      // Get all users
      path = '/users'
      
      const response = await ncRequest(baseEntity, 'GET', path, null, "getUser", ctx)
      if (response.body && response.body.users) {
        // Get details for all users
        const userPromises = response.body.users.map(async (username: string) => {
          const userResponse = await ncRequest(baseEntity, 'GET', `/users/${encodeURIComponent(username)}`, null, "getUser", ctx)
          return userResponse.body
        })
        ncUsers = await Promise.all(userPromises)
      }
      totalResults = ncUsers.length
    }
    
    if (getObj.and || getObj.or) {
      scimgateway.logWarn(baseEntity, `${action}: and/or filter not implemented, only first filter applied`)
    }

    // Convert Nextcloud users to SCIM format
    const scimUsers = ncUsers.map(ncUser => ncUserToScim(ncUser, baseEntity))
    
    // Apply pagination
    if (totalResults !== null) {
      ret.totalResults = totalResults
      ret.Resources = scimUsers.slice(targetStartIndex - 1, targetStartIndex - 1 + targetCount)
      ret.startIndex = targetStartIndex
    } else {
      ret.totalResults = scimUsers.length
      ret.Resources = scimUsers.slice(0, targetCount)
      ret.startIndex = 1
    }

    scimgateway.logDebug(baseEntity, `handling ${action} ret=${JSON.stringify(ret)}`)
    return ret
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// createUser
// =================================================
scimgateway.createUser = async (baseEntity: string, userObj: Record<string, any>,  ctx: undefined | Record<string, any>) => {
  const action = 'createUser'
  scimgateway.logDebug(baseEntity, `handling ${action} userObj=${JSON.stringify(userObj)} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // Convert SCIM user to Nextcloud format
    const ncUser = scimToNcUser(userObj, baseEntity)
    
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
    body.password = createRandomPassword(32) //scimgateway.generateRandomPassword(32)

    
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
    
    const response = await ncRequest(baseEntity, 'POST', '/users', body, "createUser", ctx)
    
    // Check for specific Nextcloud errors
    if (response.statusCode >= 400) {
      const errorMsg = response.body?.message || response.statusMessage
      
      // Check if user already exists
      if (errorMsg && (errorMsg.includes('already exists') || errorMsg.includes('exist'))) {
        scimgateway.logWarn(baseEntity, `${action}: user ${ncUser.userid} already exists`)
        // Return success for idempotent operations
        return null
      }
      
      throw new Error(`${errorMsg || response.statusMessage} - ${JSON.stringify(response.body)}`)
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully created user ${ncUser.userid}`)
    return null
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// deleteUser
// =================================================
scimgateway.deleteUser = async (baseEntity: string, id: string,  ctx: undefined | Record<string, any>) => {
  const status_messages: Record<number, string> = {
      100: "successful",
      101: "failure",
  }
  const action = 'deleteUser'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // IMPLEMENTATION OF METHOD 1: Deactivate user instead of deleting
    // This prevents data loss and allows for user reactivation
    // Nextcloud OCS API: PUT /ocs/v1.php/cloud/users/{userid} with enabled=false
    
    const response = await ncRequest(baseEntity, 'PUT', `/users/${encodeURIComponent(id)}/disable`, {}, "disableUser", ctx)
    
    if (response.statusCode >= 400) {
      // Check if user doesn't exist (Nextcloud returns 101 for non-existent user)
      if (response.body && (response.body.statuscode === 101 || response.body.message?.includes('does not exist'))) {
        // User already doesn't exist - return success for idempotent operation
        scimgateway.logWarn(baseEntity, `${action}: user ${id} does not exist, treating as success`)
        return null
      }
      throw new Error(`${response.statusMessage} - ${JSON.stringify(response.body)}`)
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully DEACTIVATED (not deleted) user ${id}`)
    return null
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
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
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// getGroups
// =================================================
scimgateway.getGroups = async (baseEntity: string, getObj: Record<string, any>, attributes: string[],  ctx: undefined | Record<string, any>) => {
  const status_messages: Record<number, string> = {
    100: 'successful'
 }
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
        const allGroupsResponse = await ncRequest(baseEntity, 'GET', '/groups', null, "getGroup", ctx)
        if (allGroupsResponse.body && allGroupsResponse.body.groups) {
          ncGroups = allGroupsResponse.body.groups
        }
        
        // Filter groups where user is a member
        const groupsWithUser: string[] = []
        for (const groupId of ncGroups) {
          const groupResponse = await ncRequest(baseEntity, 'GET', `/groups/${encodeURIComponent(groupId)}`, null, "getGroup", ctx)
          if (groupResponse.body && groupResponse.body.users && groupResponse.body.users.includes(userId)) {
            groupsWithUser.push(groupId)
          }
        }
        ncGroups = groupsWithUser
        totalResults = ncGroups.length
      } else {
        // Simple filtering
        path = `/groups?search=${encodeURIComponent(getObj.value)}`
        
        const response = await ncRequest(baseEntity, 'GET', path, null, "getGroup", ctx)
        if (response.body && response.body.groups) {
          ncGroups = response.body.groups
        }
        totalResults = ncGroups.length
      }
    } else if (getObj.rawFilter) {
      scimgateway.logWarn(baseEntity, `${action}: advanced filtering not fully supported: ${getObj.rawFilter}`)
      path = '/groups'
      
      const response = await ncRequest(baseEntity, 'GET', path, null, "getGroup", ctx)
      if (response.body && response.body.groups) {
        ncGroups = response.body.groups
      }
      totalResults = ncGroups.length
    } else {
      // Get all groups
      path = '/groups'
      
      const response = await ncRequest(baseEntity, 'GET', path, null, "getGroup", ctx)
      if (response.body && response.body.groups) {
        ncGroups = response.body.groups
      }
      totalResults = ncGroups.length
    }
    
    if (getObj.and || getObj.or) {
      scimgateway.logWarn(baseEntity, `${action}: and/or filter not implemented, only first filter applied`)
    }

    // Convert Nextcloud groups to SCIM format
    // Get members for each group if needed
    const scimGroups: any[] = []
    for (const groupId of ncGroups) {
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

      scimGroups.push(ncGroupToScim(groupId, members, displayname))
    }
    
    // Apply pagination
    if (totalResults !== null) {
      ret.totalResults = totalResults
      ret.Resources = scimGroups.slice(targetStartIndex - 1, targetStartIndex - 1 + targetCount)
      ret.startIndex = targetStartIndex
    } else {
      ret.totalResults = scimGroups.length
      ret.Resources = scimGroups.slice(0, targetCount)
      ret.startIndex = 1
    }

    scimgateway.logDebug(baseEntity, `handling ${action} ret=${JSON.stringify(ret)}`)
    return ret
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// createGroup
// =================================================
scimgateway.createGroup = async (baseEntity: string, groupObj: Record<string, any>, ctx: undefined | Record<string, any>) => {
  const action = 'createGroup'
  scimgateway.logDebug(baseEntity, `handling ${action} groupObj=${JSON.stringify(groupObj)} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    // Get group ID from displayName or externalId
    const groupId = groupObj.externalId
    
    const displayName =groupObj.displayName
    
    if (!groupId || !displayName) {
      throw new Error(`${action}: no displayName and  externalId provided for group creation`)
    }
    
    // Create the group
    const body = { groupid: groupId }
    const response = await ncRequest(baseEntity, 'POST', '/groups', body, "createGroup", ctx)
    
    if (response.statusCode >= 400) {
      // Check if group already exists
      if (response.body && (response.body.statuscode === 101 || response.body.message?.includes('already exists'))) {
        scimgateway.logWarn(baseEntity, `${action}: group ${groupId} already exists`)
        return null
      }
      throw new Error(`${response.statusMessage} - ${JSON.stringify(response.body)}`)
    }

    // Modify group name
    scimgateway.modifyGroup(baseEntity, groupId, {displayName: displayName}, ctx)
    
    // Add members if provided
    if (groupObj.members && Array.isArray(groupObj.members)) {
      for (const member of groupObj.members) {
        if (member.value && member.operation !== 'delete') {
          // Add user to group
          await ncRequest(baseEntity, 'POST', `/users/${encodeURIComponent(member.value)}/groups`, {
          // await ncRequest(baseEntity, 'POST', `/groups/${encodeURIComponent(groupId)}/members`, {
          //  userid: member.value
            groupid: groupId
          }, "addUserToGroup", ctx)
        }
      }
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully created group ${groupId}`)
    return {id: groupId}
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================
// deleteGroup
// =================================================
scimgateway.deleteGroup = async (baseEntity: string, id: string,  ctx: undefined | Record<string, any>) => {
  const action = 'deleteGroup'
  scimgateway.logDebug(baseEntity, `handling ${action} id=${id} passThrough=${ctx ? 'true' : 'false'}`)

  try {
    const response = await ncRequest(baseEntity, 'DELETE', `/groups/${encodeURIComponent(id)}`, null, "deleteGroup", ctx)
    
    if (response.statusCode >= 400) {
      // Check if group doesn't exist
      if (response.body && (response.body.statuscode === 101 || response.body.message?.includes('does not exist'))) {
        return null
      }
      throw new Error(`${response.statusMessage} - ${JSON.stringify(response.body)}`)
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully deleted group ${id}`)
    return null
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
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
            // Remove user from group
            // await ncRequest(baseEntity, 'DELETE', `/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(member.value)}`, null, "removeUserFromGroup", ctx)
            await ncRequest(baseEntity, 'DELETE', `/users/${encodeURIComponent(member.value)}/groups`, {
              groupid: id
            }, "removeUserFromGroup", ctx)
          } else {
            // Add user to group
            await ncRequest(baseEntity, 'POST', `/users/${encodeURIComponent(member.value)}/groups`, {
              // await ncRequest(baseEntity, 'POST', `/groups/${encodeURIComponent(id)}/members`, {
              //   userid: member.value
              groupid: id
            }, "addUserToGroup", ctx)
          }
        }
      }
    }
    
    scimgateway.logInfo(baseEntity, `${action}: successfully modified group ${id}`)
    return null
    
  } catch (err: any) {
    throw new Error(`${action} error: ${err.message}`)
  }
}

// =================================================================================
// Cleanup on exit
// =================================================================================
process.on('SIGTERM', () => {
  scimgateway.logInfo('undefined', 'received SIGTERM, shutting down gracefully')
})
process.on('SIGINT', () => {
  scimgateway.logInfo('undefined', 'received SIGINT, shutting down gracefully')
})
