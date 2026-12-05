import type { SudhiBridgeApi } from '../electron/preload/index';

declare global {
  interface Window {
    sudhi: SudhiBridgeApi;
  }
}

export {};
