import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const DEFAULT_TEMPLATE =
	'{"status":"{status}","workflow_name":"{workflow_name}","prompt_id":"{prompt_id}","timestamp":"{timestamp}","queue_remaining":"{queue_remaining}","node_type":"{node_type}","error_message":"{exception_message}"}';

let audioCtx;

function getCtx() {
	if (!audioCtx) {
		const Ctx = window.AudioContext || window.webkitAudioContext;
		if (Ctx) {
			audioCtx = new Ctx();
		}
	}
	return audioCtx;
}

// Resolve the name of the currently active workflow. On frontend v1.45 the workflow
// name lives in the Pinia "workflow" store (it is not on the server-side /history).
// It is not reachable directly from `app`, so we walk Vue app -> $pinia ->
// store("workflow").activeWorkflow (a path proven by the workflow_url_loader node).
// Falls back to a placeholder name when it cannot be resolved.
function findVueApp() {
	for (const sel of ["#vue-app", "#app"]) {
		let el = document.querySelector(sel);
		while (el) {
			if (el.__vue_app__) return el.__vue_app__;
			el = el.parentElement;
		}
	}
	return document.body?.__vue_app__ ?? null;
}

function getWorkflowStore() {
	const pinia = findVueApp()?.config?.globalProperties?.$pinia;
	return pinia?._s?.get("workflow") ?? null;
}

function getWorkflowName() {
	try {
		const wf = getWorkflowStore()?.activeWorkflow;
		if (wf) {
			const raw = wf.filename || wf.path || wf.key || "";
			const base = String(raw).split(/[\\/]/).pop() || String(raw);
			return base.replace(/\.json$/i, "") || "(unsaved)";
		}
	} catch (err) {
		/* store not initialized or its internal shape changed: fall back to a placeholder */
	}
	return "(unknown)";
}

function escapeToken(value) {
	// Coerce to String() then JSON-escape (numbers/null embed safely inside quotes too).
	return JSON.stringify(String(value ?? "")).slice(1, -1);
}

function renderTemplate(template, vars) {
	// Replace {token} in a single pass: known tokens -> escaped value, unknown -> empty.
	// Replaced values are not re-scanned, so any {..} inside a value is left untouched.
	return template.replace(/\{([a-z_]+)\}/gi, (_, key) =>
		Object.prototype.hasOwnProperty.call(vars, key) ? escapeToken(vars[key]) : "",
	);
}

function shouldSendWebhook(status, trigger) {
	if (trigger === "always") {
		return true;
	}
	if (trigger === "success") {
		return status === "success";
	}
	if (trigger === "error") {
		return status !== "success";
	}
	return false;
}

function playTone(ctx, freq, type, duration, volume, startTime) {
	const osc = ctx.createOscillator();
	const gain = ctx.createGain();
	osc.type = type;
	osc.frequency.value = freq;
	gain.gain.setValueAtTime(0, startTime);
	gain.gain.linearRampToValueAtTime(volume, startTime + 0.005);
	gain.gain.setValueAtTime(volume, startTime + duration - 0.01);
	gain.gain.linearRampToValueAtTime(0, startTime + duration);
	osc.connect(gain);
	gain.connect(ctx.destination);
	osc.start(startTime);
	osc.stop(startTime + duration + 0.01);
}

function playSyntheticTone(tone, volume) {
	const ctx = getCtx();
	if (!ctx) {
		return;
	}
	ctx.resume().catch(() => {});
	const now = ctx.currentTime;
	const vol = Math.max(0, Math.min(1, volume));

	switch (tone) {
		case "chime":
			playTone(ctx, 784, "sine", 0.12, vol, now);
			playTone(ctx, 1047, "sine", 0.12, vol, now + 0.13);
			break;
		case "beep":
			playTone(ctx, 880, "sine", 0.15, vol, now);
			break;
		case "buzzer":
			playTone(ctx, 220, "square", 0.3, vol, now);
			break;
		case "low-beep":
			playTone(ctx, 330, "sine", 0.25, vol, now);
			break;
		default:
			break;
	}
}

function playNotifySound(status) {
	const volume = Math.max(
		0,
		Math.min(1, app.ui.settings.getSettingValue("JobNotify.Sound.Volume", 0.5)),
	);
	const isSuccess = status === "success";

	const customUrl = isSuccess
		? app.ui.settings.getSettingValue("JobNotify.Sound.SuccessCustomUrl", "")
		: app.ui.settings.getSettingValue("JobNotify.Sound.ErrorCustomUrl", "");

	if (customUrl && customUrl.trim()) {
		const audio = new Audio(customUrl.trim());
		audio.volume = volume;
		audio.play().catch(() => {});
		return;
	}

	const tone = isSuccess
		? app.ui.settings.getSettingValue("JobNotify.Sound.SuccessTone", "chime")
		: app.ui.settings.getSettingValue("JobNotify.Sound.ErrorTone", "buzzer");

	if (tone === "none") {
		return;
	}
	playSyntheticTone(tone, volume);
}

async function sendWebhook(status, detail, queueRemaining, workflowName) {
	if (!app.ui.settings.getSettingValue("JobNotify.Webhook.Enabled", false)) {
		return;
	}

	const url = app.ui.settings.getSettingValue("JobNotify.Webhook.Url", "").trim();
	if (!url) {
		return;
	}

	const trigger = app.ui.settings.getSettingValue("JobNotify.Webhook.Trigger", "always");
	if (!shouldSendWebhook(status, trigger)) {
		return;
	}

	const template = app.ui.settings.getSettingValue("JobNotify.Webhook.Template", DEFAULT_TEMPLATE);
	const vars = {
		status,
		workflow_name: workflowName ?? "",
		prompt_id: detail?.prompt_id ?? "",
		node_id: detail?.node_id ?? "",
		node_type: detail?.node_type ?? "",
		exception_message: detail?.exception_message ?? "",
		exception_type: detail?.exception_type ?? "",
		queue_remaining: queueRemaining,
		timestamp: new Date().toISOString(),
		comfy_host: window.location.host,
	};
	const body = renderTemplate(template, vars);
	const method = app.ui.settings.getSettingValue("JobNotify.Webhook.Method", "POST");
	const contentType = app.ui.settings.getSettingValue(
		"JobNotify.Webhook.ContentType",
		"application/json",
	);

	try {
		const resp = await fetch("/jobnotify/webhook", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				url,
				method,
				headers: { "Content-Type": contentType },
				body,
			}),
		});
		const result = await resp.json();
		if (result.ok) {
			console.log("JobNotify: webhook sent", result.status);
		} else {
			console.warn("JobNotify: webhook failed", result);
		}
	} catch (err) {
		console.warn("JobNotify: webhook error", err);
	}
}

function handleComplete(status, detail, queueRemaining, workflowName) {
	try {
		if (app.ui.settings.getSettingValue("JobNotify.Sound.Enabled", true)) {
			playNotifySound(status);
		}
		sendWebhook(status, detail, queueRemaining, workflowName).catch((err) => {
			console.warn("JobNotify: webhook error", err);
		});
	} catch (err) {
		console.warn("JobNotify: handleComplete error", err);
	}
}

app.registerExtension({
	name: "JobNotify",
	settings: [
		{
			id: "JobNotify.Sound.Enabled",
			name: "Play sound on completion",
			type: "boolean",
			defaultValue: true,
			category: ["Job Notify", "Sound", "Enabled"],
			tooltip: "Play a sound when a job completes",
		},
		{
			id: "JobNotify.Sound.Volume",
			name: "Volume",
			type: "slider",
			defaultValue: 0.5,
			attrs: { min: 0, max: 1, step: 0.05 },
			category: ["Job Notify", "Sound", "Volume"],
			tooltip: "Notification sound volume",
		},
		{
			id: "JobNotify.Sound.SuccessTone",
			name: "Success sound",
			type: "combo",
			defaultValue: "chime",
			options: ["chime", "beep", "none"],
			category: ["Job Notify", "Sound", "Success Tone"],
			tooltip: "Synthetic tone for successful jobs",
		},
		{
			id: "JobNotify.Sound.ErrorTone",
			name: "Error sound",
			type: "combo",
			defaultValue: "buzzer",
			options: ["buzzer", "low-beep", "none"],
			category: ["Job Notify", "Sound", "Error Tone"],
			tooltip: "Synthetic tone for errors and interruptions",
		},
		{
			id: "JobNotify.Sound.SuccessCustomUrl",
			name: "Success custom sound URL",
			type: "text",
			defaultValue: "",
			category: ["Job Notify", "Sound", "Success Custom URL"],
			tooltip:
				"Custom sound URL for success (overrides the tone when set)",
		},
		{
			id: "JobNotify.Sound.ErrorCustomUrl",
			name: "Error custom sound URL",
			type: "text",
			defaultValue: "",
			category: ["Job Notify", "Sound", "Error Custom URL"],
			tooltip:
				"Custom sound URL for errors (overrides the tone when set)",
		},
		{
			id: "JobNotify.Webhook.Enabled",
			name: "Enable webhook",
			type: "boolean",
			defaultValue: false,
			category: ["Job Notify", "Webhook", "Enabled"],
			tooltip: "Send a webhook on job completion",
		},
		{
			id: "JobNotify.Webhook.Url",
			name: "Webhook URL",
			type: "text",
			defaultValue: "",
			category: ["Job Notify", "Webhook", "URL"],
			tooltip: "Destination webhook URL (http/https)",
		},
		{
			id: "JobNotify.Webhook.Trigger",
			name: "Send on",
			type: "combo",
			defaultValue: "always",
			options: ["always", "success", "error"],
			category: ["Job Notify", "Webhook", "Trigger"],
			tooltip:
				"When to send: always / success only / error+interrupted",
		},
		{
			id: "JobNotify.Webhook.Method",
			name: "HTTP method",
			type: "combo",
			defaultValue: "POST",
			options: ["POST", "PUT"],
			category: ["Job Notify", "Webhook", "Method"],
			tooltip: "HTTP method for the external webhook",
		},
		{
			id: "JobNotify.Webhook.ContentType",
			name: "Content-Type header",
			type: "text",
			defaultValue: "application/json",
			category: ["Job Notify", "Webhook", "Content-Type"],
			tooltip: "Content-Type header sent to the webhook",
		},
		{
			id: "JobNotify.Webhook.Template",
			name: "Payload template (JSON)",
			type: "text",
			defaultValue: DEFAULT_TEMPLATE,
			category: ["Job Notify", "Webhook", "Template"],
			tooltip:
				"JSON template with placeholders ({status}, {workflow_name}, {prompt_id}, ...)",
		},
	],
	async setup() {
		let lastQueueRemaining = 0;
		// prompt_id -> workflow name at submit time. The active tab may have changed by
		// completion, so we record the name at execution_start (right after submit) and look
		// it up on completion. Falls back to the currently active workflow name if absent.
		const wfNameByPrompt = {};
		const resolveName = (detail) => {
			const pid = detail?.prompt_id;
			if (pid && pid in wfNameByPrompt) {
				const name = wfNameByPrompt[pid];
				delete wfNameByPrompt[pid];
				return name;
			}
			return getWorkflowName();
		};

		document.addEventListener(
			"pointerdown",
			() => {
				const ctx = getCtx();
				if (ctx) {
					ctx.resume().catch(() => {});
				}
			},
			{ once: true },
		);

		api.addEventListener("status", (event) => {
			const remaining = event.detail?.exec_info?.queue_remaining;
			if (remaining !== undefined && remaining !== null) {
				lastQueueRemaining = remaining;
			}
		});

		api.addEventListener("execution_start", (event) => {
			const pid = event.detail?.prompt_id;
			if (pid) {
				wfNameByPrompt[pid] = getWorkflowName();
			}
		});

		api.addEventListener("execution_success", (event) => {
			handleComplete("success", event.detail, lastQueueRemaining, resolveName(event.detail));
		});

		api.addEventListener("execution_error", (event) => {
			handleComplete("error", event.detail, lastQueueRemaining, resolveName(event.detail));
		});

		api.addEventListener("execution_interrupted", (event) => {
			handleComplete("interrupted", event.detail, lastQueueRemaining, resolveName(event.detail));
		});
	},
});
