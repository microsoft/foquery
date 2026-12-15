/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */

/** Reports an error from user code without interrupting the caller. */
export function reportError(win: Window & typeof globalThis, error: unknown): void {
  if (typeof win.reportError === "function") {
    win.reportError(error);
  } else {
    setTimeout(() => {
      throw error;
    }, 0);
  }
}
