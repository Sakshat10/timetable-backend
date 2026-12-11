# Sourced by EVERY curl-based test script (test-*.sh), right after it chose its base URL and before its first request. These scripts drive a RUNNING backend over HTTP and
# create, change and delete records through it, so the database they touch is whatever that server was started with. They therefore refuse to run unless:
#   1. the base URL is the disposable e2e backend: http://127.0.0.1:4010 or http://localhost:4010 (the port e2e.sh start uses; the developer's server on 4000, any other
#      port and any other host are refused, and there is no silent default to them), and
#   2. the e2e harness is healthy: `e2e/dashboard/e2e.sh health` verifies the disposable database identity (loopback, the approved name, the marker) and that the backend
#      answers on 4010.
# A refusal exits 2 before any request is made. The message never echoes the URL (it could carry credentials).
#
#   . "$(dirname "$0")/test-fixtures/require-e2e-server.sh" "$BASE_URL"
_e2e_guard_url="${1:-}"
_e2e_guard_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${_e2e_guard_url%/}" in
  http://127.0.0.1:4010|http://localhost:4010) ;;
  *)
    echo "E2E SERVER GUARD: REFUSING TO RUN. The base URL is not the disposable e2e backend (only http://127.0.0.1:4010 or http://localhost:4010 are allowed; never the server on port 4000). Start it with: bash e2e/dashboard/e2e.sh start" >&2
    exit 2
    ;;
esac
if ! bash "$_e2e_guard_root/e2e/dashboard/e2e.sh" health >/dev/null 2>&1; then
  echo "E2E SERVER GUARD: REFUSING TO RUN. The disposable e2e environment is not healthy (database identity or backend on port 4010). Check it with: bash e2e/dashboard/e2e.sh health" >&2
  exit 2
fi
echo "E2E SERVER GUARD: accepted (disposable e2e backend on port 4010, disposable database identity verified)"
unset _e2e_guard_url _e2e_guard_root
