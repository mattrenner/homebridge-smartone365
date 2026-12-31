import type { API } from 'homebridge';

import { PLATFORM_NAME, SmartOnePlatform } from './platform.js';

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, SmartOnePlatform);
};
