import axios, {
  AxiosInstance,
  AxiosError,
  InternalAxiosRequestConfig,
} from 'axios';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL, STORAGE_KEYS } from '../constants';
import { useErrorLogStore } from '../store/errorLogStore';
import { useNetworkStore } from '../store/networkStore';
import { GATE_CODES, INSTALLED_VERSION, useAppGateStore } from '../store/appGateStore';
import { retryDelayMs, shouldRetryRequest } from '@gadget-bidding/shared';
import { getDeviceId } from '../utils/deviceId';

// Create axios instance
const api: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

/** Auth routes that return 401 for bad credentials — never attach/refresh tokens */
const isPublicAuthRequest = (url?: string): boolean => {
  if (!url) return false;
  return [
    '/auth/login',
    '/auth/register',
    '/auth/verify-otp',
    '/auth/resend-otp',
    '/auth/refresh-token',
    '/auth/social',
    '/auth/signup',
    '/auth/username-available',
  ].some(path => url.includes(path));
};

// Request interceptor to add auth token (skip public auth routes)
api.interceptors.request.use(
  async (config: InternalAxiosRequestConfig) => {
    // Let React Native set multipart boundary for FormData uploads
    if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
      if (config.headers) {
        delete config.headers['Content-Type'];
      }
    }

    // Lets the server refuse bids from builds below the minimum version (→ "Time to update").
    if (config.headers) {
      config.headers['X-App-Version'] = INSTALLED_VERSION;
      // This install's random id (the server keeps a hash): bids from a seller's own phone on
      // another account are refused, and accounts sharing a phone are flagged for our team.
      const deviceId = await getDeviceId().catch(() => null);
      if (deviceId) config.headers['X-Device-Id'] = deviceId;
    }

    if (isPublicAuthRequest(config.url)) {
      return config;
    }
    try {
      const token = await SecureStore.getItemAsync(STORAGE_KEYS.ACCESS_TOKEN);
      if (token && config.headers) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    } catch (error) {
      console.error('Error getting token:', error);
    }
    return config;
  },
  error => Promise.reject(error)
);

// Flag to prevent multiple refresh attempts
let isRefreshing = false;
let failedQueue: Array<{
  resolve: (token: string) => void;
  reject: (error: any) => void;
}> = [];

const processQueue = (error: any, token: string | null = null) => {
  failedQueue.forEach(prom => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token!);
    }
  });
  failedQueue = [];
};

// Response interceptor for token refresh + error logging
api.interceptors.response.use(
  response => {
    useNetworkStore.getState().markOnline();
    return response;
  },
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & {
      _retry?: boolean;
      _attempt?: number;
    };

    // Reads only (GET/HEAD) are sent again after a dropped connection, a timeout or a server
    // error, with a short backoff: never a 4xx, never a POST (it could pay or bid twice).
    const attempt = originalRequest?._attempt ?? 0;
    if (
      originalRequest &&
      shouldRetryRequest({
        method: originalRequest.method,
        status: error.response?.status,
        code: error.code,
        serverCode: (error.response?.data as { code?: string } | undefined)?.code,
        attempt,
      })
    ) {
      originalRequest._attempt = attempt + 1;
      await new Promise(resolve => setTimeout(resolve, retryDelayMs(attempt)));
      return api(originalRequest);
    }

    // No response at all (not even an error page): the phone is offline or can't reach us.
    if (!error.response && error.code !== 'ERR_CANCELED') {
      useNetworkStore.getState().markOffline();
    }

    // Maintenance / too-old app: show the full-screen state instead of a one-off error.
    const gate = (error.response?.data as { code?: string; data?: unknown } | undefined) ?? undefined;
    if (gate?.code === GATE_CODES.MAINTENANCE || gate?.code === GATE_CODES.APP_UPDATE_REQUIRED) {
      useAppGateStore.getState().applyServerGate(gate.code, gate.data);
    }

    // Record API failures in the local error log (skip public auth routes —
    // wrong-password on a login form is not a defect worth persisting).
    if (!isPublicAuthRequest(originalRequest?.url)) {
      useErrorLogStore.getState().logError({
        message: getErrorMessage(error),
        source: 'api',
        statusCode: error.response?.status,
        path: originalRequest?.url,
      });
    }

    // Store staff taken off the team, or an account deleted (by our team, or a store owner's deletion
    // for their staff): sign out now and say why ("You were removed from TechSwap Lagos. Ask the owner
    // if this is a mistake."), instead of trying a refresh that can only fail.
    if (
      error.response?.status === 401 &&
      (gate?.code === 'NOT_ON_TEAM' || gate?.code === 'ACCOUNT_DELETED') &&
      !isPublicAuthRequest(originalRequest?.url)
    ) {
      const reason =
        (error.response?.data as { error?: string } | undefined)?.error ||
        "You're no longer on a store team. Ask the store owner to add you again.";
      await signOutLocally(reason);
      return Promise.reject(error);
    }

    if (
      error.response?.status === 401 &&
      !originalRequest._retry &&
      !isPublicAuthRequest(originalRequest.url)
    ) {
      if (isRefreshing) {
        // If already refreshing, queue this request
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then(token => {
            if (originalRequest.headers) {
              originalRequest.headers.Authorization = `Bearer ${token}`;
            }
            return api(originalRequest);
          })
          .catch(err => Promise.reject(err));
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const refreshToken = await SecureStore.getItemAsync(
          STORAGE_KEYS.REFRESH_TOKEN
        );

        if (!refreshToken) {
          throw new Error('No refresh token');
        }

        console.log('Refreshing token...');
        const response = await axios.post(
          `${API_BASE_URL}/auth/refresh-token`,
          {
            refresh_token: refreshToken,
          }
        );

        const { access_token, refresh_token: newRefreshToken } =
          response.data.data || {};

        // Validate access token before storing - SecureStore only accepts strings
        if (!access_token || typeof access_token !== 'string') {
          throw new Error('Invalid access token received from server');
        }

        // Store new access token
        await SecureStore.setItemAsync(STORAGE_KEYS.ACCESS_TOKEN, access_token);

        // Store new refresh token if provided (token rotation)
        if (newRefreshToken && typeof newRefreshToken === 'string') {
          await SecureStore.setItemAsync(
            STORAGE_KEYS.REFRESH_TOKEN,
            newRefreshToken
          );
        }

        console.log('Token refreshed successfully');

        // Process queued requests
        processQueue(null, access_token);

        // Retry original request with new token
        if (originalRequest.headers) {
          originalRequest.headers.Authorization = `Bearer ${access_token}`;
        }

        return api(originalRequest);
      } catch (refreshError) {
        console.error('Token refresh failed:', refreshError);
        processQueue(refreshError, null);

        // Clear tokens and route the user back to the login screens.
        await signOutLocally('Session expired, please sign in again');

        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    }

    return Promise.reject(error);
  }
);

/**
 * Forget this phone's session and go back to the sign-in screens, with a note saying why.
 * One note per sign-out: requests already in flight would otherwise each add one.
 */
let signingOut = false;
async function signOutLocally(message: string) {
  if (signingOut) return;
  signingOut = true;
  try {
    await SecureStore.deleteItemAsync(STORAGE_KEYS.ACCESS_TOKEN);
    await SecureStore.deleteItemAsync(STORAGE_KEYS.REFRESH_TOKEN);
    await SecureStore.deleteItemAsync(STORAGE_KEYS.USER);

    try {
      // Lazy require: authStore's service imports this module, so a static
      // import would create a load-time cycle.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { useAuthStore } = require('../store/authStore');
      useAuthStore.setState({
        user: null,
        interfaceType: null,
        isAuthenticated: false,
        isLoading: false,
      });
    } catch (navError) {
      console.error('Failed to reset auth state:', navError);
    }

    try {
      // Live updates belong to the session that just ended.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('./socket.service').socketService.disconnect();
    } catch (socketError) {
      console.error('Failed to close the live connection:', socketError);
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { useToastStore } = require('../store/toastStore');
      useToastStore.getState().show(message, 'info');
    } catch (toastError) {
      console.error('Failed to show sign-out note:', toastError);
    }
  } finally {
    // A later, separate sign-out shows its own note.
    setTimeout(() => {
      signingOut = false;
    }, 3000);
  }
}

export default api;

// Helper to extract error message
export const getErrorMessage = (error: unknown): string => {
  const sanitizeMessage = (message?: string): string | undefined => {
    if (!message) return undefined;

    if (
      message.includes('gadgets_condition_check') ||
      message.includes('violates check constraint')
    ) {
      return 'Please choose a supported gadget condition and try again.';
    }

    return message;
  };

  if (axios.isAxiosError(error)) {
    if (!error.response) {
      return 'No internet connection. Please check your network and try again.';
    }

    const data = error.response?.data as
      | {
          error?: string;
          message?: string;
          errors?: Record<string, string[]>;
        }
      | undefined;

    // Surface the first field-level validation error if present
    if (data?.errors) {
      const firstField = Object.values(data.errors).find(
        messages => Array.isArray(messages) && messages.length > 0
      );
      if (firstField?.[0]) {
        return sanitizeMessage(firstField[0]) || firstField[0];
      }
    }

    // Backend sends { success: false, error: "..." }; keep `message` as fallback
    return (
      sanitizeMessage(data?.error) ||
      sanitizeMessage(data?.message) ||
      sanitizeMessage(error.message) ||
      'An error occurred'
    );
  }
  if (error instanceof Error) {
    return sanitizeMessage(error.message) || error.message;
  }
  return 'An unexpected error occurred';
};
