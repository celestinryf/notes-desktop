import { isMacPlatform } from '../shared/primary-key.mts';

const onMac = isMacPlatform(navigator.platform);
const onWindows = /^Win/.test(navigator.platform);

export { onMac, onWindows };
