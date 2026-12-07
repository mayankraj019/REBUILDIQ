import fs from 'node:fs';

const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LINUX_CHROMIUM_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

export const BROWSER_SECURITY_ARGS_BASE = [
  '--disable-gpu',
  '--disable-local-file-access',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--disable-translate',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-first-run',
  '--safebrowsing-disable-auto-update',
  '--disable-dev-shm-usage',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--js-flags=--max-old-space-size=512',
] as const;

/**
 * Secret environment variables that MUST NEVER be inherited by browser processes
 * or isolated inspection sandboxes.
 */
export const PROHIBITED_BROWSER_SECRET_KEYS = [
  'SESSION_SECRET',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'DATABASE_URL',
  'GEMINI_API_KEY',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

/**
 * Builds an explicit allowlisted environment dictionary for browser worker processes.
 * Guarantees application secrets, database URIs, and cloud tokens are absent.
 */
export function buildIsolatedBrowserProcessEnv(ephemeralHomeDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: ephemeralHomeDir,
    TMPDIR: ephemeralHomeDir,
    XDG_CONFIG_HOME: ephemeralHomeDir,
    XDG_CACHE_HOME: ephemeralHomeDir,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
  };

  if (process.env.DISPLAY) {
    env.DISPLAY = process.env.DISPLAY;
  }

  for (const key of PROHIBITED_BROWSER_SECRET_KEYS) {
    if (key in env) {
      delete env[key];
    }
  }

  return env;
}

export function buildHardenedChromiumArgs(): string[] {
  const args: string[] = [...BROWSER_SECURITY_ARGS_BASE];
  if (process.env.PLAYWRIGHT_DISABLE_SANDBOX === 'true') {
    // Only disable Chrome's namespace sandbox when explicitly running inside an unprivileged container
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  return args;
}

export function resolveChromiumExecutablePath(): string | undefined {
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  if (fs.existsSync(MAC_CHROME_PATH)) {
    return MAC_CHROME_PATH;
  }
  for (const candidate of LINUX_CHROMIUM_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
