import { credentialScopes, deviceGrantType, oauthPaths, resourcePaths } from '../../../contracts/external-credentials.js';

export function authorizationMetadata(issuer: string) {
  return {
    issuer, authorization_endpoint: issuer + oauthPaths.authorize, token_endpoint: issuer + oauthPaths.token,
    device_authorization_endpoint: issuer + oauthPaths.deviceAuthorization, revocation_endpoint: issuer + oauthPaths.revoke,
    scopes_supported: credentialScopes, grant_types_supported: ['authorization_code', 'refresh_token', deviceGrantType],
    response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(issuer: string) {
  return { resource: issuer + resourcePaths.mcp, authorization_servers: [issuer],
    bearer_methods_supported: ['header'], scopes_supported: credentialScopes };
}

export function bearerChallenge(issuer: string): string {
  return `Bearer resource_metadata="${issuer}${oauthPaths.resourceMetadata}"`;
}
