#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { execFileSync, execSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist_fpk');

console.log('[fnOS Builder] Starting NovelAI .fpk multi-architecture packaging via fnpack...');

// 1. Ensure cmd and CGI scripts are executable
execSync(`chmod +x "${path.join(ROOT_DIR, 'cmd')}"/* 2>/dev/null || true`);
if (fs.existsSync(path.join(ROOT_DIR, 'app/ui/index.cgi'))) {
  try {
    fs.chmodSync(path.join(ROOT_DIR, 'app/ui/index.cgi'), 0o755);
  } catch {}
}

// 1.1 Locate official fnpack CLI
function resolveFnpackBinary() {
  const candidates = [
    process.env.FNPACK_BIN,
    path.join(ROOT_DIR, 'fnpack'),
    '/usr/local/bin/fnpack',
    'fnpack'
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--help'], { stdio: 'ignore' });
      return candidate;
    } catch {}
  }
  return null;
}

const fnpackBin = resolveFnpackBinary();
if (!fnpackBin) {
  console.error(
    'Error: Official "fnpack" CLI not found in PATH.\n' +
      'Please download fnpack from https://developer.fnnas.com/docs/cli/fnpack/ or set FNPACK_BIN.'
  );
  process.exit(1);
}
console.log(`Using fnpack binary: ${fnpackBin}`);

// 1.2 Ensure frontend is built
const uiDistIndex = path.join(ROOT_DIR, 'app/ui/dist/index.html');
const skipFrontend = process.argv.includes('--skip-frontend') || process.env.SKIP_FRONTEND === 'true';
if (!skipFrontend) {
  console.log('Compiling frontend dist now...');
  execSync('npm --prefix frontend run build', { cwd: ROOT_DIR, stdio: 'inherit' });
} else if (!fs.existsSync(uiDistIndex)) {
  console.log('Frontend dist not found. Compiling frontend now...');
  execSync('npm --prefix frontend install && npm --prefix frontend run build', {
    cwd: ROOT_DIR,
    stdio: 'inherit'
  });
}

// 1.3 Ensure server node_modules are installed and up to date
const serverPkgPath = path.join(ROOT_DIR, 'app/server/package.json');
if (fs.existsSync(serverPkgPath)) {
  const serverPkg = JSON.parse(fs.readFileSync(serverPkgPath, 'utf8'));
  const requiredDeps = Object.keys(serverPkg.dependencies || {});
  const missingDeps = requiredDeps.filter(dep => !fs.existsSync(path.join(ROOT_DIR, 'app/server/node_modules', dep)));
  if (missingDeps.length > 0) {
    console.log(`Missing server dependencies (${missingDeps.join(', ')}). Installing now...`);
    execSync('npm --prefix app/server install --omit=dev --cache /tmp/.npm-cache', {
      cwd: ROOT_DIR,
      stdio: 'inherit'
    });
  }
}

// 2. Read base manifest
const manifestPath = path.join(ROOT_DIR, 'manifest');
if (!fs.existsSync(manifestPath)) {
  console.error('Error: manifest file not found!');
  process.exit(1);
}

function extractChangelogFromMd(targetVersion) {
  if (process.env.APP_CHANGELOG) {
    return process.env.APP_CHANGELOG.replace(/\r?\n/g, '<br>');
  }
  const changelogPath = path.join(ROOT_DIR, 'CHANGELOGS.md');
  if (fs.existsSync(changelogPath)) {
    const content = fs.readFileSync(changelogPath, 'utf8');
    const verPattern = targetVersion
      ? targetVersion.includes('.') && targetVersion.split('.').length === 2
        ? `${targetVersion.replace(/\./g, '\\.')}(\\.0)?`
        : targetVersion.replace(/\./g, '\\.')
      : '[0-9.]+';
    const regex = new RegExp(`##\\s*\\[?v?${verPattern}\\]?[^\\n]*\\n([\\s\\S]*?)(?=\\n##|\\s*$)`, 'i');
    let match = content.match(regex);
    if (!match) {
      match = content.match(/##\s*\[?[^\]\n]+\]?[^\n]*\n([\s\S]*?)(?=\n##|\s*$)/);
    }
    const block = match ? match[1] : null;
    if (block) {
      const items = block
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.startsWith('-') || l.startsWith('*'))
        .map(l => l.replace(/^[-*]\s*/, '').replace(/\*\*([^*]+)\*\*[：:]\s*/, '$1: '));
      if (items.length > 0) {
        return items.map((item, idx) => `${idx + 1}. ${item}`).join('<br>');
      }
    }
  }
  return '';
}

function getArgValue(flag) {
  const prefix = `${flag}=`;
  const eqArg = process.argv.find(arg => arg.startsWith(prefix));
  if (eqArg) return eqArg.slice(prefix.length);
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
}

function removeJunkFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeJunkFiles(fullPath);
    } else if (entry.name === '.DS_Store') {
      fs.unlinkSync(fullPath);
    }
  }
}

let baseManifest = fs.readFileSync(manifestPath, 'utf8');
const appnameMatch = baseManifest.match(/^appname=(.+)$/m);
const versionMatch = baseManifest.match(/^version=(.+)$/m);

const appname = appnameMatch ? appnameMatch[1].trim() : 'novelai';
let version = versionMatch ? versionMatch[1].trim() : '1.0.0';

// Check for version override (via CLI --version=1.0.1 / --version 1.0.1 or APP_VERSION env var)
const overrideVersion = process.env.APP_VERSION || getArgValue('--version');
if (overrideVersion) {
  version = overrideVersion.replace(/^v/, '').trim();
  console.log(`Using target version override: ${version}`);
  baseManifest = baseManifest.replace(/^version=.+$/m, `version=${version}`);
}

const isDev = process.env.DEV_BUILD === 'true' || process.argv.includes('--dev');
const noSign = process.env.FNPACK_NOSIGN === 'true' || process.argv.includes('--nosign');
const keyPath = process.env.FNOS_KEY_PATH || getArgValue('--key');
const certPath = process.env.FNOS_CERT_PATH || getArgValue('--cert');

if (isDev) {
  console.log('Dev build mode active');
}
if (noSign) {
  console.log('Signing disabled (--nosign); packages are for local debugging only');
}

// 3. Prepare clean dist directory
if (fs.existsSync(DIST_DIR)) {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
}
fs.mkdirSync(DIST_DIR, { recursive: true });

// Supported architecture matrix
const TARGETS = [
  { name: 'all', platform: 'all' },
  { name: 'amd64', platform: 'x86' },
  { name: 'arm64', platform: 'arm' }
];

const builtPackages = [];

for (const target of TARGETS) {
  console.log(`\nPackaging for [${target.name} / platform=${target.platform}]...`);
  const stagingDir = path.join(DIST_DIR, `staging_${target.name}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  // Copy official fnpack project layout
  execSync(`cp -R "${path.join(ROOT_DIR, 'app')}" "${stagingDir}/"`);
  execSync(`cp -R "${path.join(ROOT_DIR, 'cmd')}" "${stagingDir}/"`);
  execSync(`cp -R "${path.join(ROOT_DIR, 'config')}" "${stagingDir}/"`);
  if (fs.existsSync(path.join(ROOT_DIR, 'wizard'))) {
    execSync(`cp -R "${path.join(ROOT_DIR, 'wizard')}" "${stagingDir}/"`);
  } else {
    fs.mkdirSync(path.join(stagingDir, 'wizard'), { recursive: true });
  }
  execSync(`cp "${path.join(ROOT_DIR, 'ICON.PNG')}" "${stagingDir}/"`);
  execSync(`cp "${path.join(ROOT_DIR, 'ICON_256.PNG')}" "${stagingDir}/"`);
  if (fs.existsSync(path.join(ROOT_DIR, 'PACKAGE_ICON.PNG'))) {
    execSync(`cp "${path.join(ROOT_DIR, 'PACKAGE_ICON.PNG')}" "${stagingDir}/"`);
  }
  if (fs.existsSync(path.join(ROOT_DIR, 'PACKAGE_ICON_256.PNG'))) {
    execSync(`cp "${path.join(ROOT_DIR, 'PACKAGE_ICON_256.PNG')}" "${stagingDir}/"`);
  }
  removeJunkFiles(stagingDir);

  // Build target manifest (fnpack automatically packs app/ into app.tgz and fills checksum)
  let targetManifest = baseManifest.trim();
  if (targetManifest.match(/^platform=.*$/m)) {
    targetManifest = targetManifest.replace(/^platform=.*$/m, `platform=${target.platform}`);
  } else {
    targetManifest += `\nplatform=${target.platform}`;
  }
  targetManifest = targetManifest.replace(/^os_min_version=.*$/m, '').trim();

  if (!targetManifest.match(/^install_dep_apps=.*$/m)) {
    targetManifest += '\ninstall_dep_apps=nodejs_v22';
  }

  const changelog = extractChangelogFromMd(version);
  if (changelog) {
    if (targetManifest.match(/^changelog=.*$/m)) {
      targetManifest = targetManifest.replace(/^changelog=.*$/m, `changelog=${changelog}`);
    } else {
      targetManifest += `\nchangelog=${changelog}`;
    }
  }

  targetManifest = targetManifest.replace(/^checksum=.*$/m, '').trim() + '\n';
  fs.writeFileSync(path.join(stagingDir, 'manifest'), targetManifest, 'utf8');

  // Remove any leftover output file before running fnpack
  const rawOutputFpk = path.join(DIST_DIR, `${appname}.fpk`);
  if (fs.existsSync(rawOutputFpk)) {
    fs.unlinkSync(rawOutputFpk);
  }

  // Invoke official fnpack build
  const buildArgs = ['build', '-d', stagingDir];
  if (noSign) {
    buildArgs.push('--nosign');
  } else if (keyPath && certPath) {
    buildArgs.push('--key', path.resolve(keyPath), '--cert', path.resolve(certPath));
  }

  execFileSync(fnpackBin, buildArgs, {
    cwd: DIST_DIR,
    stdio: 'inherit'
  });

  if (!fs.existsSync(rawOutputFpk)) {
    throw new Error(`Expected fnpack output not found at ${rawOutputFpk}`);
  }

  const fpkFileName = `${appname}_${version}_${target.name}.fpk`;
  const fpkPath = path.join(DIST_DIR, fpkFileName);
  fs.renameSync(rawOutputFpk, fpkPath);

  // Clean staging
  fs.rmSync(stagingDir, { recursive: true, force: true });

  const stats = fs.statSync(fpkPath);
  const sizeMb = (stats.size / (1024 * 1024)).toFixed(2);
  builtPackages.push({ name: fpkFileName, path: fpkPath, size: sizeMb, target: target.name });
}

if (isDev) {
  const primaryPkg = builtPackages.find(p => p.target === 'all') || builtPackages[0];
  if (primaryPkg) {
    const devFpkName = `${appname}-dev.fpk`;
    fs.copyFileSync(primaryPkg.path, path.join(DIST_DIR, devFpkName));
    console.log(`Dev package saved as: ${devFpkName}`);
  }
}

console.log('\n==============================================');
console.log('Build Complete for all target architectures!');
for (const pkg of builtPackages) {
  console.log(`[${pkg.target}] ${pkg.name} (${pkg.size} MB)`);
}
console.log(`Output Directory: ${DIST_DIR}`);
console.log('==============================================\n');
