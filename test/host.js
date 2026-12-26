import { createHash } from 'node:crypto';

// The production module uses the SHA-256 function shipped by SillyTavern.
globalThis.SillyTavern = {
    libs: {
        sha256: text => createHash('sha256').update(text).digest('hex'),
    },
};
