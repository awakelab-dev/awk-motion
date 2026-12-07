#!/usr/bin/env bash
# Despliegue de una instalación en el servidor con un solo comando.
# Corre DENTRO de la carpeta de la instalación (la que tiene el repositorio y su .env):
#   cd /projects/<instalación> && bash scripts/desplegar.sh [--simular] [--forzar]
#
# En orden, y se detiene con un mensaje claro en cuanto algo falla:
#   1. Comprobaciones: .env con DATABASE_URL y PORT, el proceso PM2 cuya cwd es esta carpeta y la cola
#      (si hay trabajos en curso se detiene, salvo --forzar).
#   2. git pull --ff-only.
#   3. pnpm install --frozen-lockfile y pnpm build. Si el build falla, NO reinicia: la API sigue con la
#      versión anterior.
#   4. prisma migrate status. Si hay migraciones pendientes: copia de la base con pg_dump (la clave sale
#      del DATABASE_URL del .env, nunca se escribe ni se muestra) y después pnpm db:migrate
#      (prisma migrate deploy). Si la copia o la migración fallan, NO reinicia.
#   5. Reinicia el proceso PM2 y comprueba que queda online, que no se reinicia en bucle y que la API
#      responde en su PORT. Si todo está bien, pm2 save.
#
# Opciones:
#   --simular   Hace solo las comprobaciones de lectura (cola, proceso, commits y migraciones que llegarían)
#               y muestra los pasos sin ejecutarlos.
#   --forzar    Despliega aunque haya trabajos en curso en la cola (la API espera SHUTDOWN_GRACE_SEC y la
#               cola retoma lo pendiente al volver).
#
# Variables opcionales (para el servidor los valores por defecto ya sirven):
#   DESPLIEGUE_NODE (24)            versión de Node de nvm para pnpm y el build
#   DESPLIEGUE_NODE_PM2 (default)   versión de Node de nvm donde está PM2
#   DESPLIEGUE_CA                   certificado para NODE_EXTRA_CA_CERTS (~/.wilox/rds-global-bundle.pem)
#   DESPLIEGUE_BACKUPS (~/backups)  carpeta de las copias de la base
#   DESPLIEGUE_ESPERA (10)          segundos de espera tras el reinicio
#   PG_DUMP                         ruta de pg_dump (por defecto el de PostgreSQL 18 si existe)
set -euo pipefail
umask 022

# git pull puede reescribir este archivo mientras corre: bash seguiría leyendo el nuevo a medias.
# Por eso se ejecuta siempre una copia temporal (la versión nueva rige desde el despliegue siguiente).
if [ -z "${DESPLIEGUE_COPIA:-}" ]; then
  COPIA_SCRIPT="$(mktemp "${TMPDIR:-/tmp}/desplegar.XXXXXX")"
  cp "$0" "$COPIA_SCRIPT"
  DESPLIEGUE_COPIA="$COPIA_SCRIPT" exec bash "$COPIA_SCRIPT" "$@"
fi
trap 'rm -f "$DESPLIEGUE_COPIA"' EXIT

SIMULAR=0
FORZAR=0
for arg in "$@"; do
  case "$arg" in
    --simular) SIMULAR=1 ;;
    --forzar) FORZAR=1 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Opción desconocida: $arg (usa --simular, --forzar o --help)"; exit 2 ;;
  esac
done

DIR="$(pwd -P)"
NOMBRE="$(basename "$DIR")"
NODE_BUILD="${DESPLIEGUE_NODE:-24}"
NODE_PM2="${DESPLIEGUE_NODE_PM2:-default}"
CA="${DESPLIEGUE_CA:-$HOME/.wilox/rds-global-bundle.pem}"
BACKUPS="${DESPLIEGUE_BACKUPS:-$HOME/backups}"
ESPERA="${DESPLIEGUE_ESPERA:-10}"
BUILD_LOG="$HOME/$NOMBRE-build.log"
if [ -z "${PG_DUMP:-}" ]; then
  if [ -x /usr/lib/postgresql/18/bin/pg_dump ]; then PG_DUMP=/usr/lib/postgresql/18/bin/pg_dump; else PG_DUMP=pg_dump; fi
fi
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# ── Utilidades ─────────────────────────────────────────────────────────────────────────────────────
titulo() { printf '\n== %s\n' "$*"; }
info() { printf '   %s\n' "$*"; }
alto() { printf '\nALTO: %s\n' "$*" >&2; exit 1; }
# Ejecuta un paso o, con --simular, solo lo muestra.
paso() {
  printf '   $ %s\n' "$*" >&2
  [ "$SIMULAR" = 1 ] && return 0
  "$@"
}

HAY_NVM=0
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  HAY_NVM=1
  nvm use "$NODE_BUILD" >/dev/null || alto "nvm no tiene Node $NODE_BUILD (DESPLIEGUE_NODE)."
fi
# PM2 vive en otro Node de nvm: cada llamada en su propia subshell.
pm2_() {
  if [ "$HAY_NVM" = 1 ]; then ( nvm use "$NODE_PM2" >/dev/null && pm2 "$@" ); else pm2 "$@"; fi
}

[ -d .git ] && [ -f package.json ] && [ -f scripts/desplegar.sh ] \
  || alto "Ejecútalo en la carpeta raíz de una instalación (la que tiene .git y scripts/desplegar.sh)."
for c in git node pnpm psql curl; do command -v "$c" >/dev/null || alto "Falta el comando $c."; done
command -v "$PG_DUMP" >/dev/null || alto "Falta pg_dump ($PG_DUMP)."
command -v pm2 >/dev/null || [ "$HAY_NVM" = 1 ] || alto "Falta pm2."

# Una sola ejecución a la vez por instalación.
exec 9>"/tmp/desplegar-$NOMBRE.lock"
flock -n 9 || alto "Ya hay otro despliegue de $NOMBRE en marcha."

# Lee una variable del .env (sin comillas), sin mostrarla.
leer_env() {
  node -e '
    const k = process.argv[1] + "=";
    const l = require("fs").readFileSync(".env", "utf8").split("\n").find((x) => x.startsWith(k));
    if (l) process.stdout.write(l.slice(k.length).trim().replace(/^["\x27]|["\x27]$/g, ""));
  ' "$1"
}
# Exporta PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD y PGSSLMODE desde DATABASE_URL.
# Se llama SIEMPRE dentro de una subshell, para que la clave no quede en el entorno del script.
conexion_bd() {
  local vars
  # shellcheck disable=SC2016 # código JS, no shell
  vars="$(node -e '
    const l = require("fs").readFileSync(".env", "utf8").split("\n").find((x) => x.startsWith("DATABASE_URL="));
    if (!l) process.exit(1);
    const u = new URL(l.slice(13).trim().replace(/^["\x27]|["\x27]$/g, ""));
    const q = (s) => "\x27" + s.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    const out = {
      PGHOST: u.hostname, PGPORT: u.port || "5432", PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
      PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
      PGSSLMODE: u.searchParams.get("sslmode") || "prefer",
    };
    process.stdout.write(Object.entries(out).map(([k, v]) => `export ${k}=${q(v)}`).join("\n"));
  ')" || return 1
  eval "$vars"
}

# ── 1. Comprobaciones ──────────────────────────────────────────────────────────────────────────────
titulo "1/5 Comprobaciones ($DIR$([ "$SIMULAR" = 1 ] && echo ', SIMULACIÓN'))"
[ -f .env ] || alto "No hay .env en $DIR."
PORT="$(leer_env PORT)"
[ -n "$PORT" ] || alto "El .env no tiene PORT."
[ -n "$(leer_env DATABASE_URL)" ] || alto "El .env no tiene DATABASE_URL."
RAMA="$(git rev-parse --abbrev-ref HEAD)"
info "Rama $RAMA · commit $(git log --oneline -1) · PORT $PORT"

JLIST="$(pm2_ jlist 2>/dev/null)" || alto "No pude leer la lista de PM2 (pm2 jlist)."
PROCESO="$(printf '%s\n' "$JLIST" | node -e '
  const dir = process.argv[1];
  const txt = require("fs").readFileSync(0, "utf8");
  const json = txt.slice(txt.indexOf("["));
  const lista = JSON.parse(json || "[]");
  const mios = lista.filter((p) => {
    const cwd = (p.pm2_env && p.pm2_env.pm_cwd) || "";
    return cwd === dir || cwd.startsWith(dir + "/");
  });
  if (mios.length !== 1) { console.error(mios.length ? "varios: " + mios.map((p) => p.name).join(", ") : "ninguno"); process.exit(1); }
  process.stdout.write(mios[0].name);
' "$DIR")" || alto "No encuentro un único proceso PM2 con cwd en $DIR (pm2 jlist)."
info "Proceso PM2: $PROCESO ($(pm2_ jlist 2>/dev/null | node -e '
  const t = require("fs").readFileSync(0, "utf8"); const l = JSON.parse(t.slice(t.indexOf("[")));
  const p = l.find((x) => x.name === process.argv[1]); process.stdout.write(p ? p.pm2_env.status : "?");
' "$PROCESO"))"

COLA="$( (conexion_bd && psql -X -q -t -A -F ' ' -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FILTER (WHERE status = 'running'), count(*) FILTER (WHERE status = 'queued') FROM \"QueueTask\"") 2>&1 )" \
  || alto "No pude leer la cola en la base: $COLA"
read -r EN_CURSO EN_ESPERA <<<"$COLA"
info "Cola: $EN_CURSO en curso, $EN_ESPERA en espera"
if [ "$EN_CURSO" != 0 ]; then
  if [ "$FORZAR" = 1 ]; then
    info "Hay trabajos en curso; sigo por --forzar (la cola los retoma tras el reinicio; un render a medias se repite)."
  elif [ "$SIMULAR" = 1 ]; then
    info "AVISO: con trabajos en curso el despliegue real se detendría aquí (salvo --forzar)."
  else
    alto "Hay $EN_CURSO trabajos en curso en la cola. Espera a que terminen o repite con --forzar."
  fi
fi

# ── 2. Código ──────────────────────────────────────────────────────────────────────────────────────
titulo "2/5 Bajar el código"
ANTES="$(git rev-parse HEAD)"
if [ "$SIMULAR" = 1 ]; then
  git fetch -q || alto "git fetch falló."
  info "Commits que llegarían:"
  git log --oneline 'HEAD..@{u}' | sed 's/^/     /'
  NUEVAS="$(git diff --name-only HEAD '@{u}' -- packages/db/prisma/migrations | grep -c 'migration.sql$' || true)"
  info "Migraciones nuevas en esos commits: $NUEVAS"
fi
paso git pull --ff-only || alto "git pull --ff-only falló (¿cambios locales o historia divergente?). No se tocó nada más: revisa git status."
[ "$SIMULAR" = 1 ] || info "$(git rev-parse --short "$ANTES") → $(git log --oneline -1)"

# ── 3. Instalar y compilar ─────────────────────────────────────────────────────────────────────────
titulo "3/5 Instalar y compilar (log en $BUILD_LOG)"
# En un clon limpio el postinstall de @wilox/db necesita @wilox/shared compilado.
paso pnpm --filter @wilox/shared build >/dev/null || alto "Falló el build de @wilox/shared. La API sigue con la versión anterior."
paso pnpm install --frozen-lockfile >/dev/null || alto "pnpm install --frozen-lockfile falló. La API sigue con la versión anterior."
if [ "$SIMULAR" = 1 ]; then
  paso pnpm build
else
  printf '   $ pnpm build > %s\n' "$BUILD_LOG"
  if ! pnpm build >"$BUILD_LOG" 2>&1; then
    tail -30 "$BUILD_LOG"
    alto "BUILD FALLÓ: no se reinicia la API (sigue con la versión anterior). Log completo: $BUILD_LOG"
  fi
  [ -d apps/web/dist ] && chmod -R a+rX apps/web/dist
  tail -4 "$BUILD_LOG" | sed 's/^/   /'
fi

# ── 4. Migraciones ─────────────────────────────────────────────────────────────────────────────────
titulo "4/5 Migraciones"
if [ "$SIMULAR" = 1 ]; then
  paso pnpm db:status
  info "Si hubiera pendientes: copia con pg_dump en $BACKUPS y pnpm db:migrate."
else
  ESTADO="$(pnpm db:status 2>&1 || true)"
  PENDIENTES="$(printf '%s\n' "$ESTADO" | grep -E '^[0-9]{14}_' || true)"
  if printf '%s\n' "$ESTADO" | grep -q 'up to date'; then
    info "Sin migraciones pendientes."
  elif [ -n "$PENDIENTES" ]; then
    info "Pendientes:"; printf '%s\n' "$PENDIENTES" | sed 's/^/     /'
    (umask 077 && mkdir -p "$BACKUPS")
    COPIA="$BACKUPS/$NOMBRE-$(date +%F-%H%M%S).dump"
    info "Copia de la base en $COPIA"
    ( umask 077 && conexion_bd && "$PG_DUMP" -Fc --no-owner --no-acl -f "$COPIA" ) \
      || alto "Falló la copia de la base (pg_dump). No se migró ni se reinició: la API sigue con la versión anterior."
    [ -s "$COPIA" ] || alto "La copia $COPIA quedó vacía. No se migró ni se reinició."
    info "Copia: $(du -h "$COPIA" | cut -f1)"
    if ! pnpm db:migrate; then
      alto "LA MIGRACIÓN FALLÓ: no se reinicia la API. Copia previa en $COPIA. Revisa con pnpm db:status antes de seguir."
    fi
  else
    printf '%s\n' "$ESTADO" | tail -15
    alto "No pude leer el estado de las migraciones (pnpm db:status). No se reinició la API."
  fi
fi

# ── 5. Reiniciar y comprobar ───────────────────────────────────────────────────────────────────────
titulo "5/5 Reiniciar $PROCESO"
estado_pm2() {
  # shellcheck disable=SC2016 # código JS, no shell
  pm2_ jlist 2>/dev/null | node -e '
    const t = require("fs").readFileSync(0, "utf8"); const l = JSON.parse(t.slice(t.indexOf("[")));
    const p = l.find((x) => x.name === process.argv[1]);
    process.stdout.write(p ? `${p.pm2_env.status} ${p.pm2_env.restart_time}` : "desconocido 0");
  ' "$1"
}
if [ "$SIMULAR" = 1 ]; then
  printf '   $ NODE_EXTRA_CA_CERTS=%s pm2 restart %s --update-env\n' "$CA" "$PROCESO"
  printf '   $ curl http://127.0.0.1:%s/api/auth/me   (espera una respuesta HTTP < 500)\n' "$PORT"
  printf '   $ pm2 save\n'
  titulo "Simulación terminada: no se cambió nada."
  exit 0
fi
if [ -f "$CA" ]; then
  info "\$ NODE_EXTRA_CA_CERTS=$CA pm2 restart $PROCESO --update-env"
  NODE_EXTRA_CA_CERTS="$CA" pm2_ restart "$PROCESO" --update-env >/dev/null || alto "pm2 restart $PROCESO falló."
else
  info "AVISO: no existe $CA; reinicio sin NODE_EXTRA_CA_CERTS."
  info "\$ pm2 restart $PROCESO --update-env"
  pm2_ restart "$PROCESO" --update-env >/dev/null || alto "pm2 restart $PROCESO falló."
fi
sleep "$ESPERA"
read -r ST1 R1 <<<"$(estado_pm2 "$PROCESO")"
sleep 5
read -r ST2 R2 <<<"$(estado_pm2 "$PROCESO")"
info "Estado: $ST2 · reinicios $R2"
[ "$ST2" = online ] && [ "$R1" = "$R2" ] \
  || alto "$PROCESO no quedó estable ($ST1/$R1 → $ST2/$R2). Mira: pm2 logs $PROCESO --err --lines 50 (commit anterior: $(git rev-parse --short "$ANTES"))"
CODIGO="$(curl -s -o /dev/null -m 15 -w '%{http_code}' "http://127.0.0.1:$PORT/api/auth/me" || true)"
info "API en el puerto $PORT: HTTP $CODIGO"
case "$CODIGO" in
  [1-4][0-9][0-9]) ;;
  *) alto "La API no responde bien en el puerto $PORT (HTTP $CODIGO). Mira: pm2 logs $PROCESO --err --lines 50 (commit anterior: $(git rev-parse --short "$ANTES"))" ;;
esac
pm2_ save >/dev/null && info "pm2 save hecho."

titulo "DESPLIEGUE OK: $NOMBRE en $(git log --oneline -1)"
