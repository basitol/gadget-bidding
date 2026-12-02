// Expo's default Metro config, plus: ignore `.claude/` at the repo root. Agent worktrees live in
// `.claude/worktrees/*` (full copies of the repo); without this, every file they write reloads the app.
const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

const claudeDir = path.resolve(__dirname, '../../.claude');
const escape = s => s.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');
const existing = config.resolver.blockList;
config.resolver.blockList = [
  ...(Array.isArray(existing) ? existing : existing ? [existing] : []),
  new RegExp(`^${escape(claudeDir)}[/\\\\].*`),
];

module.exports = config;
