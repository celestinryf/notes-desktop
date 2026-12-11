import { isMacPlatform, systemBinOf } from '../shared/primary-key.mts';

const onMac = isMacPlatform(navigator.platform);
const onWindows = /^Win/.test(navigator.platform);
const systemBin = systemBinOf(navigator.platform);

export { onMac, onWindows, systemBin };
