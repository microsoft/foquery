/*!
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */
import * as Types from "./types.js";
import { FoQueryRootNode as BaseFoQueryRootNode } from "./foquery-root-node.js";
import { enableFoQueryDevtools, type FoQueryDevtoolsOption } from "./devtools.js";

export class FoQueryRootNode extends BaseFoQueryRootNode {
  #disableDevtools: (() => void) | undefined;

  constructor(
    win: Window & typeof globalThis,
    rootName: string = "Root",
    options?: Types.HistoryOptions & {
      arbiter?: (candidates: Types.FoQueryXmlElement[]) => Types.FoQueryXmlElement;
      devtools?: FoQueryDevtoolsOption;
    },
  ) {
    super(win, rootName, options);

    if (options?.devtools) {
      this.#disableDevtools = enableFoQueryDevtools(this, options.devtools);
    }
  }

  public override dispose(): void {
    this.#disableDevtools?.();
    this.#disableDevtools = undefined;
    super.dispose();
  }
}
