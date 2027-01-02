/** Items of which the first one is always at hand. `isBefore` says which of two comes first. */
export class Heap<T> {
  private readonly items: T[] = [];

  constructor(private readonly isBefore: (a: T, b: T) => boolean) {}

  first(): T | undefined {
    return this.items[0];
  }

  add(item: T): void {
    let index = this.items.length;
    while (index > 0) {
      const above = (index - 1) >> 1;
      if (!this.isBefore(item, this.items[above]!)) {
        break;
      }
      this.items[index] = this.items[above]!;
      index = above;
    }
    this.items[index] = item;
  }

  take(): T | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (last === undefined || this.items.length === 0) {
      return top;
    }
    let index = 0;
    for (let below = 1; below < this.items.length; below = 2 * index + 1) {
      const other = this.items[below + 1];
      if (other !== undefined && this.isBefore(other, this.items[below]!)) {
        below += 1;
      }
      if (!this.isBefore(this.items[below]!, last)) {
        break;
      }
      this.items[index] = this.items[below]!;
      index = below;
    }
    this.items[index] = last;
    return top;
  }
}
