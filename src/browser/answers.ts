/** A limited wait for a frame or tab, whose scripts or server may never answer. */

export class Answers<K extends object> {
  private readonly silent = new WeakSet<K>();

  /**
   * What `ask` gives, or undefined when it takes longer than `ms`. `key` is then not asked again until that late answer
   * comes, so a dead frame or tab costs the wait once and not on every observation.
   */
  async within<T>(key: K, ms: number, ask: () => Promise<T>): Promise<T | undefined> {
    if (this.silent.has(key)) return undefined;
    const answer = ask();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        this.silent.add(key);
        const heard = () => this.silent.delete(key);
        answer.then(heard, heard);
        resolve(undefined);
      }, ms);
    });
    try {
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
