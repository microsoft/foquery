/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
export * from "./iframe.js";
export { connectFoQueryChildFrameDevtools as connectFoQueryChildFrame } from "./iframe-devtools.js";
import { installFoQueryIFrameDevtools } from "./iframe-devtools.js";

installFoQueryIFrameDevtools();
