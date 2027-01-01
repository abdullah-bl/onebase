import { password } from "onebase/auth";

/** Tokens of an outside provider: "name.what the provider says about them.when it runs out, in ms.how long checking takes, in ms.anything". */
export default {
  methods: [password()],
  authenticate: async (token: string, ctx: any) => {
    const [subject, role, until, ms] = token.split(".");
    if (Number(ms)) await new Promise((resolve) => setTimeout(resolve, Number(ms)));
    if (await ctx.db.query("down").first()) throw new Error("The provider's keys didn't load.");
    if (Date.now() > Number(until)) return null;
    return { subject: subject!, tokenIdentifier: `test|${subject}`, role };
  },
};
