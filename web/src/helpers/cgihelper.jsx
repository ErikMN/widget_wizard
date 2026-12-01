/**
 * cgihelper
 *
 * Helper functions for making CGI requests to the server.
 */
const DEFAULT_OPTIONS = {
  cache: 'no-store',
  credentials: 'same-origin',
  headers: {
    'Content-Type': 'application/json'
    // 'Content-Type': 'application/x-www-form-urlencoded',
  }
};

const serverFetch = async (url, init = {}) => {
  const options = { ...DEFAULT_OPTIONS, ...init };
  const response = await fetch(url, options);
  return response;
};

const serverPost = (url, body) => {
  return serverFetch(url, { method: 'POST', body });
};

export const serverPatch = (url, body) => {
  return serverFetch(url, { method: 'PATCH', body });
};

export const serverGet = (url, options = {}) => {
  return serverFetch(url, { ...options, method: 'GET' });
};

export const getCgiResponse = async (path) => {
  const resp = (await fetch(path)).text();
  return resp;
};

export const getCgiResponseJSON = async (path) => {
  const resp = (await fetch(path)).json();
  return resp;
};

export const jsonRequest = async (url, body) => {
  try {
    const response = await serverPost(url, JSON.stringify(body));
    if (!response.ok) {
      console.error(`jsonRequest: HTTP ${response.status} from ${url}`);
    }
    try {
      const json = await response.json();
      if (!response.ok && !json?.error) {
        return null;
      }
      return json;
    } catch (jsonError) {
      console.error('jsonRequest: invalid JSON response', jsonError);
      return null;
    }
  } catch (error) {
    console.error('jsonRequest: network error', error);
    return null;
  }
};

export const cgiRequest = async (url, body) => {
  try {
    const response = await serverPost(url, JSON.stringify(body));
    return response;
  } catch (error) {
    console.error(error);
  }
};

export const getParam = async (param) => {
  const PARAMS_BASE_PATH = '/axis-cgi/param.cgi?action=list&group=';
  try {
    const resp = await getCgiResponse(`${PARAMS_BASE_PATH}${param}`);
    const parsedData = resp.substring(resp.indexOf('=') + 1);
    return parsedData;
  } catch (error) {
    console.error(error);
    return error;
  }
};
