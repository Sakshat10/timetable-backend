#!/bin/bash

# Quick Academic Year API test using existing school/admin
# Run after ensuring you have a valid session

BASE_URL="${BASE_URL:-http://localhost:4010}"  # the disposable e2e backend only (never 4000, the developer's own server)
. "$(dirname "$0")/test-fixtures/require-e2e-server.sh" "$BASE_URL"  # GUARD: refuses (exit 2) unless this is the disposable e2e backend; must stay before the first request

echo "=== Quick Academic Year API Test ==="
echo ""

echo "1. Health Check"
curl -s $BASE_URL/health | jq .
echo ""

echo "2. Test unauthenticated access (should fail)"
curl -s -X POST $BASE_URL/api/academic-years \
  -H "Content-Type: application/json" \
  -d '{"name": "2026-27", "startDate": "2026-04-01", "endDate": "2027-03-31"}' | jq .
echo ""

echo "Test completed. For full tests, provide existing school/admin credentials."
