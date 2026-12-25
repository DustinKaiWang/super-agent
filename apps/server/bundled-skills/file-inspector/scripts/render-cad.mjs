import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { exportDwgRenderScene, tryConvertDwgToDxfWithOda } from './inspect-dwg.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RENDER_PY_PATH = path.join(SCRIPT_DIR, 'render-cad.py');

const KNOWN_FLAGS = new Set([
  'help',
  'out',
  'bbox',
  'layers',
  'queries',
  'markers',
  'highlight',
  'dpi',
  'width',
  'height',
  'grid',
  'no-grid',
  'scene-json',
]);

const BOOLEAN_FLAGS = new Set(['help', 'grid', 'no-grid']);

export const HELP_TEXT = `file-inspector — high-fidelity CAD renderer (DWG/DXF -> PNG)

Usage:
  node render-cad.mjs <file.dwg|file.dxf|scene.json> --out <out.png> [options]

Options:
  --out <path.png>        Output PNG path (required)
  --bbox x1,y1,x2,y2      Crop/zoom to world coordinate bounding box
  --layers "L1,L2"        Filter layers (case-insensitive, comma-separated)
  --queries "A,B"         Match text/attrib/dimension and highlight with red boxes
  --markers "x,y:label"   Overlay custom blue crosshairs (semicolon-separated)
  --highlight <file.json> Overlay polygon regions with translucent fill and labels
  --dpi <int>             Output DPI (default: 200)
  --width <int>           Target width in pixels (default: 1800)
  --height <int>          Target height in pixels (default: 1200)
  --no-grid               Hide world coordinate grid and tick labels
  --help                  Show this help text
`;

const PYTHON_HOW_TO_FIX = [
  'Install uv (https://docs.astral.sh/uv/) so render-cad.mjs can auto-provision ezdxf, matplotlib, and Pillow in an isolated cache',
  'Or install dependencies into your Python environment: pip install ezdxf matplotlib Pillow',
];

function usageError(message) {
  const err = new Error(message);
  err.cliCode = 'USAGE';
  return err;
}

function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (!KNOWN_FLAGS.has(key)) throw usageError(`Unknown option: --${key}`);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = value === undefined ? true : value !== 'false';
      continue;
    }
    if (value === undefined) {
      i += 1;
      if (i >= argv.length) throw usageError(`Missing value for --${key}`);
      value = String(argv[i]);
    }
    flags[key] = value;
  }
  return { file: positionals[0], flags };
}

async function canExec(cmd, args, execFn) {
  try {
    await execFn(cmd, args, { timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe available Python rendering runtime.
 * Prefers `uv run --no-project --with ezdxf --with matplotlib --with Pillow python`,
 * then falls back to system `python3`/`python` with required packages installed.
 */
export async function probePythonRuntime(deps = {}) {
  const execFn = deps.execFile || execFileAsync;
  const platform = deps.platform || process.platform;

  if (await canExec('uv', ['--version'], execFn)) {
    return {
      ok: true,
      mode: 'uv',
      command: 'uv',
      prefixArgs: ['run', '--no-project', '--with', 'ezdxf', '--with', 'matplotlib', '--with', 'Pillow', 'python'],
    };
  }

  const candidates = platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    if (await canExec(bin, ['-c', 'import ezdxf, matplotlib, PIL'], execFn)) {
      return {
        ok: true,
        mode: 'python',
        command: bin,
        prefixArgs: [],
      };
    }
  }

  return {
    ok: false,
    error: 'PYTHON_RENDER_UNAVAILABLE',
    message: 'Neither `uv` nor a Python environment with ezdxf, matplotlib, and Pillow is available.',
    howToFix: PYTHON_HOW_TO_FIX,
  };
}

function parseJsonLine(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        return JSON.parse(line);
      } catch {
        // Keep scanning upward.
      }
    }
  }
  return null;
}

/**
 * Render a DWG, DXF, or pre-exported scene JSON file to a high-fidelity PNG.
 *
 * @param {string} filePath
 * @param {object} [options]
 * @param {string} options.out Output PNG path (required)
 * @param {string} [options.bbox] World bbox "x1,y1,x2,y2"
 * @param {string|string[]} [options.layers] Layer filter
 * @param {string|string[]} [options.queries] Substring text queries to highlight
 * @param {string} [options.markers] Custom markers "x,y:label;..."
 * @param {string} [options.highlight] Path to regions.json overlay
 * @param {number} [options.dpi=200]
 * @param {number} [options.width=1800]
 * @param {number} [options.height=1200]
 * @param {boolean} [options.grid=true]
 * @param {object} [deps]
 */
export async function renderCad(filePath, options = {}, deps = {}) {
  if (!filePath) return { ok: false, error: 'USAGE', message: 'Missing input file path' };
  if (!options.out) return { ok: false, error: 'USAGE', message: 'Missing required option: --out <path.png>' };

  const cwd = deps.cwd || process.cwd();
  const inputPath = path.resolve(cwd, filePath);
  const outPath = path.resolve(cwd, options.out);
  if (!fs.existsSync(inputPath)) {
    return { ok: false, error: 'FILE_NOT_FOUND', message: `Cannot read file "${inputPath}"`, path: inputPath };
  }

  const runtime = deps.pythonRuntime || await probePythonRuntime(deps);
  if (!runtime || !runtime.ok) {
    return runtime || {
      ok: false,
      error: 'PYTHON_RENDER_UNAVAILABLE',
      message: 'Python render runtime is unavailable.',
      howToFix: PYTHON_HOW_TO_FIX,
    };
  }

  const execFn = deps.execFile || execFileAsync;
  const tmpRoot = deps.tmpdir || os.tmpdir();
  const tmpDir = await fsp.mkdtemp(path.join(tmpRoot, 'file-inspector-render-cad-'));
  try {
    const ext = path.extname(inputPath).toLowerCase();
    const pyArgs = [...runtime.prefixArgs, RENDER_PY_PATH];

    if (ext === '.dwg') {
      const odaResult = await tryConvertDwgToDxfWithOda(inputPath, tmpDir, deps);
      if (odaResult && odaResult.ok && odaResult.dxfPath) {
        pyArgs.push('--input', odaResult.dxfPath);
      } else {
        const scene = await exportDwgRenderScene(inputPath, deps);
        if (!scene || scene.error) {
          return {
            ok: false,
            error: scene?.error || 'DWG_DECODE_FAILED',
            message: scene?.message || 'Failed to decode DWG for rendering.',
            ...(scene?.howToFix ? { howToFix: scene.howToFix } : {}),
            ...(scene?.attempts ? { attempts: scene.attempts } : {}),
          };
        }
        const scenePath = path.join(tmpDir, 'scene.json');
        await fsp.writeFile(scenePath, JSON.stringify(scene), 'utf8');
        pyArgs.push('--scene-json', scenePath);
      }
    } else if (ext === '.json') {
      pyArgs.push('--scene-json', inputPath);
    } else {
      pyArgs.push('--input', inputPath);
    }

    pyArgs.push('--out', outPath);

    if (options.bbox) pyArgs.push('--bbox', String(options.bbox));
    if (options.layers) {
      const val = Array.isArray(options.layers) ? options.layers.join(',') : String(options.layers);
      if (val.trim()) pyArgs.push('--layers', val);
    }
    if (options.queries) {
      const val = Array.isArray(options.queries) ? options.queries.join(',') : String(options.queries);
      if (val.trim()) pyArgs.push('--queries', val);
    }
    if (options.markers) pyArgs.push('--markers', String(options.markers));
    if (options.highlight) pyArgs.push('--highlight', path.resolve(cwd, String(options.highlight)));
    if (options.dpi !== undefined && options.dpi !== null) pyArgs.push('--dpi', String(options.dpi));
    if (options.width !== undefined && options.width !== null) pyArgs.push('--width', String(options.width));
    if (options.height !== undefined && options.height !== null) pyArgs.push('--height', String(options.height));
    if (options.grid === false) pyArgs.push('--no-grid');
    else pyArgs.push('--grid');

    const { stdout, stderr } = await execFn(runtime.command, pyArgs, {
      timeout: deps.renderTimeoutMs || 180000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });

    const parsed = parseJsonLine(stdout);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
    return {
      ok: false,
      error: 'RENDER_BAD_OUTPUT',
      message: `render-cad.py did not emit valid JSON output. stderr: ${String(stderr || '').slice(0, 500)}`,
    };
  } catch (error) {
    const parsed = parseJsonLine(error?.stdout);
    if (parsed && typeof parsed === 'object') return parsed;
    return {
      ok: false,
      error: 'RENDER_FAILED',
      message: error?.message || String(error),
      ...(error?.stderr ? { stderr: String(error.stderr).slice(0, 500) } : {}),
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function run(argv = [], deps = {}) {
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    return { ok: false, error: 'USAGE', message: error.message };
  }
  const { file, flags } = parsed;
  if (!file) return { ok: false, error: 'USAGE', message: 'Missing input file', help: HELP_TEXT };
  if (!flags.out) return { ok: false, error: 'USAGE', message: 'render-cad requires --out <path.png>' };

  return await renderCad(file, {
    out: flags.out,
    bbox: flags.bbox,
    layers: flags.layers,
    queries: flags.queries,
    markers: flags.markers,
    highlight: flags.highlight,
    dpi: flags.dpi !== undefined ? Number(flags.dpi) : undefined,
    width: flags.width !== undefined ? Number(flags.width) : undefined,
    height: flags.height !== undefined ? Number(flags.height) : undefined,
    grid: flags['no-grid'] ? false : true,
  }, deps);
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const writeStdout = deps.writeStdout || ((text) => process.stdout.write(text));
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    writeStdout(`${HELP_TEXT}\n`);
    if (typeof deps.setExitCode === 'function') deps.setExitCode(0);
    return { exitCode: 0 };
  }
  const result = await run(argv, deps);
  writeStdout(`${JSON.stringify(result)}\n`);
  const exitCode = result && result.ok ? 0 : 1;
  if (typeof deps.setExitCode === 'function') deps.setExitCode(exitCode);
  else if (exitCode !== 0) process.exitCode = 1;
  return { exitCode, result };
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? scriptPath.toLowerCase() === entryPath.toLowerCase()
    : scriptPath === entryPath;
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'INTERNAL_ERROR', message: error?.message || String(error) })}\n`);
    process.exitCode = 1;
  });
}
