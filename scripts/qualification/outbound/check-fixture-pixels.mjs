import { readFileSync } from 'node:fs';
import pixels from '../../release/png-pixel-evidence.cjs';

const [, , file, ...colors] = process.argv;
const result = pixels.inspectScreenshotPixels(readFileSync(file).toString('base64'), colors);
console.log(JSON.stringify(result));
