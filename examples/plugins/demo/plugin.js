// Coder Plugin Demo - exercises the full postMessage SDK.
(function () {
    "use strict";

    let pluginToken = null;
    let apiUrl = null;
    let pendingPortRequests = new Map();

    const statusEl = document.getElementById("status");
    const contextList = document.getElementById("context-list");
    const apiTestBtn = document.getElementById("api-test-btn");
    const apiResult = document.getElementById("api-result");
    const portBtn = document.getElementById("port-btn");
    const portInput = document.getElementById("port-input");
    const portResult = document.getElementById("port-result");
    const messageLog = document.getElementById("message-log");

    function log(direction, type, data) {
        const entry = document.createElement("div");
        entry.className = "log-entry log-" + direction;
        const time = new Date().toLocaleTimeString();
        entry.innerHTML =
            '<span class="log-time">' + time + "</span> " +
            '<span class="log-dir">' + direction.toUpperCase() + "</span> " +
            '<span class="log-type">' + type + "</span>" +
            (data ? '<pre class="log-data">' + JSON.stringify(data, null, 2) + "</pre>" : "");
        messageLog.prepend(entry);
    }

    function setStatus(text, className) {
        statusEl.textContent = text;
        statusEl.className = "status " + className;
    }

    function renderContext(payload) {
        contextList.innerHTML = "";
        var fields = [
            ["API URL", payload.apiUrl],
            ["Workspace ID", payload.workspaceId],
            ["Agent ID", payload.agentId],
            ["Chat ID", payload.chatId],
            ["Plugin Slug", payload.pluginSlug],
            ["Token", payload.pluginToken ? payload.pluginToken.substring(0, 15) + "..." : "N/A"],
        ];
        for (var i = 0; i < fields.length; i++) {
            var dt = document.createElement("dt");
            dt.textContent = fields[i][0];
            var dd = document.createElement("dd");
            dd.textContent = fields[i][1] || "N/A";
            contextList.appendChild(dt);
            contextList.appendChild(dd);
        }
    }

    // Handle incoming messages from the host.
    window.addEventListener("message", function (event) {
        var msg = event.data;
        if (!msg || !msg.type || !msg.type.startsWith("coder-plugin:")) {
            return;
        }

        log("recv", msg.type, msg.payload);

        switch (msg.type) {
            case "coder-plugin:init":
                pluginToken = msg.payload.pluginToken;
                apiUrl = msg.payload.apiUrl;
                renderContext(msg.payload);
                setStatus("Connected", "status-connected");
                apiTestBtn.disabled = false;
                portBtn.disabled = false;

                // Send ready acknowledgment.
                var readyMsg = { type: "coder-plugin:ready" };
                window.parent.postMessage(readyMsg, "*");
                log("send", readyMsg.type, null);
                break;

            case "coder-plugin:token-refresh":
                pluginToken = msg.payload.pluginToken;
                setStatus("Token Refreshed", "status-connected");
                // Test the new token.
                fetchBuildInfo();
                break;

            case "coder-plugin:port-response":
                var requestId = msg.payload.requestId;
                if (pendingPortRequests.has(requestId)) {
                    pendingPortRequests.get(requestId)(msg.payload);
                    pendingPortRequests.delete(requestId);
                }
                portResult.textContent = JSON.stringify(msg.payload, null, 2);
                break;
        }
    });

    // API test: fetch /api/v2/buildinfo.
    function fetchBuildInfo() {
        if (!pluginToken || !apiUrl) {
            apiResult.textContent = "Not initialized yet";
            return;
        }
        apiResult.textContent = "Fetching...";
        fetch(apiUrl + "/api/v2/buildinfo", {
            headers: { "Coder-Session-Token": pluginToken },
        })
            .then(function (res) { return res.json(); })
            .then(function (data) {
                apiResult.textContent = JSON.stringify(data, null, 2);
                log("info", "api-response", { status: "ok", endpoint: "/api/v2/buildinfo" });
            })
            .catch(function (err) {
                apiResult.textContent = "Error: " + err.message;
                log("info", "api-error", { error: err.message });
            });
    }

    apiTestBtn.addEventListener("click", fetchBuildInfo);

    // Port URL request.
    portBtn.addEventListener("click", function () {
        var port = parseInt(portInput.value, 10);
        if (isNaN(port) || port <= 0) {
            portResult.textContent = "Invalid port number";
            return;
        }
        var requestId = "port-" + Date.now() + "-" + Math.random().toString(36).substring(2, 8);
        var msg = {
            type: "coder-plugin:port-request",
            payload: { port: port, requestId: requestId },
        };
        pendingPortRequests.set(requestId, function () { });
        window.parent.postMessage(msg, "*");
        log("send", msg.type, msg.payload);
        portResult.textContent = "Requesting port URL for :" + port + "...";
    });
})();
