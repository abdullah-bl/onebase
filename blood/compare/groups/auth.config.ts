/** Any token is a user's name. */
export default { authenticate: async (token: string) => ({ subject: token, tokenIdentifier: `test|${token}` }) };
