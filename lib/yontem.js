import { readFileSync, writeFileSync } from "node:fs";

import { METHODS } from "./kayit-bolucu.js";

/**
 * Which way Engelsiz gets past the filter right now. When the internet
 * provider changes its filter, `findWorking` tries the others and keeps the
 * first that opens the test site; the choice is saved, so it holds after a
 * restart.
 */
export class MethodChoice {
  #file;
  #onChange;
  #index = 0;

  /**
   * @param {{
   *   file?: string,
   *   onChange?: (before: import("./kayit-bolucu.js").Method, now: import("./kayit-bolucu.js").Method) => void,
   * }} [options]  `file`: where the choice is kept (none: not kept).
   */
  constructor(options = {}) {
    this.#file = options.file;
    this.#onChange = options.onChange;
    if (this.#file === undefined) return;
    try {
      const name = readFileSync(this.#file, "utf8").trim();
      this.#index = Math.max(
        0,
        METHODS.findIndex((method) => method.name === name),
      );
    } catch {
      // First start: the first method.
    }
  }

  get current() {
    return METHODS[this.#index] ?? METHODS[0];
  }

  /**
   * Tries the method in use, then the others in order, and keeps the first
   * that works. When none works (the internet is down, or the filter beats
   * them all) nothing changes.
   * @param {(method: import("./kayit-bolucu.js").Method) => Promise<boolean>} works
   * @returns {Promise<import("./kayit-bolucu.js").Method | undefined>}
   */
  async findWorking(works) {
    const order = [this.#index, ...METHODS.keys()].filter(
      (index, position, all) => all.indexOf(index) === position,
    );
    for (const index of order) {
      const method = METHODS[index];
      if (method === undefined || !(await works(method).catch(() => false))) continue;
      if (index !== this.#index) {
        const before = this.current;
        this.#index = index;
        this.#save();
        this.#onChange?.(before, method);
      }
      return method;
    }
    return undefined;
  }

  #save() {
    if (this.#file === undefined) return;
    try {
      writeFileSync(this.#file, `${this.current.name}${String.fromCharCode(10)}`);
    } catch {
      // Kept for this run anyway.
    }
  }
}
