/** Earth supplies the worker realm; Engine owns the coastline distance-field protocol. */
import { installCoastlineSdfWorkerKernel, type CoastlineSdfWorkerScope } from "@foss-earth/engine/browser";

installCoastlineSdfWorkerKernel({ scope: self as unknown as CoastlineSdfWorkerScope, now: () => performance.now() });
