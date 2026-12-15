import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { api as defaultApi, type ApiClient, type AuthState } from './api';

const ApiContext = createContext<ApiClient>(defaultApi);

export function ApiProvider({ client = defaultApi, children }: { client?: ApiClient; children: ReactNode }) {
  // Sign back in through the refresh cookie once, when the app starts.
  useEffect(() => {
    if (client.state.status === 'loading') void client.restore();
  }, [client]);
  return <ApiContext.Provider value={client}>{children}</ApiContext.Provider>;
}

export const useApi = (): ApiClient => useContext(ApiContext);

export function useAuth(): AuthState {
  const client = useApi();
  return useSyncExternalStore(client.subscribe, () => client.state);
}
