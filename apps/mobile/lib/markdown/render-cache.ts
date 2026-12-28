/** Keep recent, content-derived render results across FlashList cell reuse.
 * Bound both entry count and total input length, including streaming edits. */
export class RenderCache<T> {
  private readonly entries = new Map<string, T>();
  private length = 0;

  constructor(private readonly limit: number, private readonly maxChars: number) {}

  get(key: string) {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: T) {
    if (key.length > this.maxChars) return;
    if (this.entries.delete(key)) this.length -= key.length;
    this.entries.set(key, value);
    this.length += key.length;
    while (this.entries.size > this.limit || this.length > this.maxChars) {
      const oldest = this.entries.keys().next().value!;
      this.entries.delete(oldest);
      this.length -= oldest.length;
    }
  }
}
