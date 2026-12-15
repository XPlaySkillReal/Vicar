// Minimal leveled logger. Never pass secrets to it.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[process.env.VICAR_LOG_LEVEL ?? 'info'] ?? LEVELS.info;

function emit(level, scope, args) {
  if (LEVELS[level] < threshold) return;
  const time = new Date().toISOString().slice(11, 19);
  const line = `${time} ${level.padEnd(5)} [${scope}]`;
  (level === 'error' || level === 'warn' ? console.error : console.log)(line, ...args);
}

export function logger(scope) {
  return {
    debug: (...a) => emit('debug', scope, a),
    info: (...a) => emit('info', scope, a),
    warn: (...a) => emit('warn', scope, a),
    error: (...a) => emit('error', scope, a),
  };
}
