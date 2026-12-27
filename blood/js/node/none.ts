// Modules that onebase's code mentions but this server never gets as far as using.
export const SHARE_ENV = Symbol("SHARE_ENV");
export class Database {
  constructor() {
    throw new Error("bun:sqlite isn't in this server: functions use ctx.db.");
  }
}
export const constants = {};
export const plugin = () => {};
export default {};
