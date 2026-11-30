// Unit tests never read packages/backend/.env (it holds live Termii/Resend keys).
// jest.config.js maps `dotenv` here, so config/index.ts's dotenv.config() loads nothing.
const config = () => ({ parsed: {} });

module.exports = { config, parse: () => ({}), populate: () => undefined, configDotenv: config };
