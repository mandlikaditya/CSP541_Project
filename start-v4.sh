#!/bin/bash
# Start Self-Healing Platform V4 (Kubernetes-native)
# Requires: kubectl context pointing to cluster with Sock Shop + Chaos Mesh deployed

set -e

echo "=== Self-Healing Platform V4 ==="
echo "Checking Kubernetes connectivity..."
kubectl get pods -n sock-shop --no-headers | wc -l | xargs -I{} echo "Sock Shop pods: {}"

echo ""
echo "Starting Sock Shop port-forward (front-end → http://localhost:8079)..."
kubectl port-forward -n sock-shop svc/front-end 8079:80 &
PORTFORWARD_PID=$!
echo "Port-forward PID: $PORTFORWARD_PID"

echo ""
echo "Starting Self-Healing Dashboard (→ http://localhost:8080)..."
cd "$(dirname "$0")/backend"
node server.js &
BACKEND_PID=$!

echo ""
echo "=== Platform Ready ==="
echo "  Self-Healing Dashboard : http://localhost:8080"
echo "  Sock Shop Front-end    : http://localhost:8079"
echo ""
echo "Press Ctrl+C to stop all services."

# Cleanup on exit
trap "echo 'Stopping...'; kill $PORTFORWARD_PID $BACKEND_PID 2>/dev/null; exit 0" INT TERM

wait
