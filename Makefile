.PHONY: install build test lint clean agent-install agent-uninstall agent-logs
install:
	npm install
	npm rebuild better-sqlite3
build:
	npm run build
test:
	npm test
lint:
	npm run lint
clean:
	rm -rf dist node_modules

# Mac relay agent: make agent-install RELAY_URL=http://<relay-tailnet-ip>:8788
agent-install: build
	deploy/install-agent.sh $(RELAY_URL)
agent-uninstall:
	launchctl bootout gui/$$(id -u)/com.thingsmcp.relay
	rm -f ~/Library/LaunchAgents/com.thingsmcp.relay.plist
agent-logs:
	tail -f ~/Library/Logs/things-mcp-relay.log
