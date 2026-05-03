@echo off
REM Wrapper around the locally-built Claude Code CLI from this repo.
REM Used by the trading-agent worker (CLAUDE_CODE_CLI_PATH) so spawned
REM agent processes use OUR fork (with Gemini-on-Vertex auth bypass)
REM rather than the system-installed `claude` binary.
node "%~dp0dist\cli.mjs" %*
