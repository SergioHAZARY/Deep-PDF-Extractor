#!/bin/bash
set -e

# Post-merge setup: keep the environment in sync after task merges
npm install --no-audit --no-fund
