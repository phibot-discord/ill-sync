import assert from "node:assert/strict";
import test from "node:test";
import { phiraProxyHeaders, phiraProxyTarget } from "./phira-proxy.ts";

test("phiraProxyTarget allows only https URLs on Phira hosts", () => {
	assert.equal(
		phiraProxyTarget("https://phira.5wyxi.com/user/44"),
		"https://phira.5wyxi.com/user/44",
	);
	assert.equal(
		phiraProxyTarget("https://phira-cdn.5wyxi.com/abc?sign=1"),
		"https://phira-cdn.5wyxi.com/abc?sign=1",
	);
	assert.equal(
		phiraProxyTarget("https://files.phira.cn/img.thumbnail"),
		"https://files.phira.cn/img.thumbnail",
	);
	assert.equal(
		phiraProxyTarget("https://phira.mivik.cn/img"),
		"https://phira.mivik.cn/img",
	);
	assert.equal(phiraProxyTarget("http://phira.5wyxi.com/user/44"), undefined);
	assert.equal(phiraProxyTarget("https://evil5wyxi.com/user/44"), undefined);
	assert.equal(phiraProxyTarget("https://169.254.169.254/latest"), undefined);
	assert.equal(phiraProxyTarget(""), undefined);
});

test("phiraProxyHeaders forwards safe headers and strips proxy secrets", () => {
	const h = phiraProxyHeaders(
		new Headers({
			accept: "application/json",
			"x-phi-proxy-key": "secret",
			"x-phira-target": "https://phira.5wyxi.com/user/44",
			cookie: "a=b",
		}),
	);
	assert.equal(h.get("accept"), "application/json");
	assert.equal(h.get("user-agent"), "PhiBot-WebUI");
	assert.equal(h.get("x-phi-proxy-key"), null);
	assert.equal(h.get("x-phira-target"), null);
	assert.equal(h.get("cookie"), null);
});
