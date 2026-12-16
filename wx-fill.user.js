// ==UserScript==
// @name         外宣邀约 · 一键填入（填表助手）
// @namespace    wx-invite-helper
// @version      3.1.4
// @description  页签条上多一个「＋」：同一个页面能开多个页签、各自设筛选条件（在页签上点右键也行）
// @description  点开「新增」自动预填固定值，选好基地/社区后按空档挑好预约时间；支持工作台 #dsh-fill= 推送与 Alt+Shift+V 粘贴填表（提交由你自己点）
// @author       annan
// @match        http://wx.qgxkt.doupeixun.cn/*
// @match        https://wx.qgxkt.doupeixun.cn/*
// @grant        none
// @run-at       document-end
// ==/UserScript==

/* 外宣邀约 · 一键填入（填表助手 v3.1.4 二合一版）
   ① 页签条「＋」或右键页签：同一页面多开页签、各自筛选。
   ② 点开「新增」：自动填固定项（基地/社区留白防错），选完社区自动挑最近可约时段。
   ③ 工作台推 #dsh-fill= 或按 Alt+Shift+V：粘贴核心信息 JSON 一键填入。
   最后那一下「提交」永远由你自己点。 */
(function () {
	'use strict';
	if (window.__dshWxFillLoaded) return;   // 同一个页面/frame 只装一次
	window.__dshWxFillLoaded = true;

	var FIXED = {"channel":"1","post":"运营","gender":"男"};                  // 固定值：招聘渠道 / 面试岗位 / 性别
	var WX_FORM = "/XianxiaZp/Yaoyue/Post";               // 「新增」那一页的路径
	var VERSION = '3.1.4';
	// 火狐 Greasemonkey 4 等 WebExtension 隔离沙箱会为 window 套上 Xray 包装：
	// 1) 沙箱内全局 fetch 禁止传相对路径（会报 "/Basic/... is not a valid URL."），需先补全 origin；
	// 2) 隔离沙箱下不能调用 Xray 包装过的 window.fetch（传沙箱对象会触发 Permission denied），应直接使用沙箱自身的 fetch 或 XHR。
	var isXraySandbox = (typeof cloneInto === 'function')
		|| Boolean(typeof window !== 'undefined' && window && window.wrappedJSObject);
	var nativeFetch = (!isXraySandbox && typeof window !== 'undefined' && typeof window.fetch === 'function')
		? window.fetch.bind(window)
		: (typeof fetch === 'function' ? fetch : null);

	/* ---- 下面这些函数是注入进来的（wx-userscript.core.mjs 里那几个真函数，别在这儿改） ---- */
	function parseRule(text) {
	var raw = String(text == null ? '' : text).replace(/<br\s*\/?>/gi, '\n');
	var cap = /单小时面试上限：\s*(\d+)/.exec(raw);
	var date = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(raw);
	var win = /预约面试时间：\s*(\d{1,2})点\s*-\s*(\d{1,2})点/.exec(raw);
	var hours = [];
	var re = /(\d{1,2}):00-(\d{1,2}):00：\s*(\d+)\s*人/g;
	var m;
	while ((m = re.exec(raw)) !== null) {
		hours.push({ hour: String(m[1]).padStart(2, '0'), count: Number(m[3]) });
	}
	if (!cap || !hours.length) return { ok: false, error: '这段不是 GetYyCount 的格式' };
	var pad = function (n) { return String(n).padStart(2, '0'); };
	return {
		ok: true,
		community: (raw.split('\n')[0] || '').trim(),
		from: win ? pad(Number(win[1])) : '',
		to: win ? pad(Number(win[2])) : '',
		cap: Number(cap[1]),
		date: date ? date[1] + '-' + pad(date[2]) + '-' + pad(date[3]) : '',
		hours: hours,
	};
}

function pickSlot(rule, opts = {}) {
	if (!rule || rule.ok === false) return { ok: false, error: (rule && rule.error) || '没有规则' };
	const now = opts.now || {};
	const sameDay = String(now.date || '') === String(rule.date || '');
	const nowHour = Number(now.hour);
	const nowMinute = Number(now.minute);

	// 可约窗口（网站自己写的 `预约面试时间：13点-20点`）**也要算进去**：
	// 那几行占用里会把窗口**外面**的小时也列出来（滨江 20:00-21:00：0 人就是这样），
	// 但用户不约窗口外的时段（2026-10-15 说的："今天填满了，该去明天找"）。
	// 口径：from ≤ 小时 < to（`13点-20点` = 13..19 共 7 格）。窗口读不出来时就不筛。
	const winFrom = Number(rule.from);
	const winTo = Number(rule.to);
	const hasWindow = Number.isFinite(winFrom) && Number.isFinite(winTo) && winTo > winFrom;
	const inWindow = (hour) => !hasWindow || (hour >= winFrom && hour < winTo);

	// ⚠️ 2026-10-15 用户改的口径：**从当天最早的空档开始**，不再从"现在这个小时"开始。
	// 他的原话："它自动输入的时间是从当前的时间开始的，如果今天之前的时间可以填，
	// 就应该从那里填……逻辑上我是可以填的，只要是同一天" —— 网站并不校验面试时间过没过。
	// 所以：窗口内**从头找第一格空的**；只有正好落在"当前这个小时"时，
	// 分钟才按现在往上取整到 10 档（10:37 → 10:40），其余一律 `00`。
	let candidates = 0;
	for (const item of rule.hours) {
		const hour = Number(item.hour);
		if (!inWindow(hour)) continue;
		candidates += 1;
		if (item.count >= rule.cap) continue;
		const isNow = sameDay && Number.isFinite(nowHour) && hour === nowHour;
		const minute = isNow
			? String(Math.min(50, Math.ceil((nowMinute || 0) / 10) * 10)).padStart(2, '0')
			: '00';
		return {
			ok: true,
			date: rule.date,
			hour: item.hour,
			minute: minute,
			reason: (sameDay ? '今天' : '明天') + ' ' + item.hour + ':' + minute
				+ ' 还有位置（上限 ' + rule.cap + '，已约 ' + item.count + '）',
		};
	}
	// 报错**不带日子**：日子由 `pickAcrossDays()` 加在头上（不然"后天：明天的时段都排满了"很怪）
	const range = rule.from && rule.to ? '可约时段 ' + rule.from + ':00-' + rule.to + ':00，' : '';
	return {
		ok: false,
		error: candidates
			? '时段都排满了（' + range + '单小时上限 ' + rule.cap + '）'
			: '没有可约的时段（' + range + '窗口里一格都没有）',
	};
}

function dayLabel(index) {
	const n = Number(index);
	if (!Number.isFinite(n) || n < 0) return '';
	if (n === 0) return '今天';
	if (n === 1) return '明天';
	if (n === 2) return '后天';
	if (n === 3) return '大后天';
	return n + 1 + '天后';
}

function slotOfDay(rule, index, now = {}) {
	const day = dayLabel(index);
	if (!rule || rule.ok === false) {
		return { ok: false, error: day + '：' + ((rule && rule.error) || '没拿到占用') };
	}
	const slot = pickSlot(rule, { now: index === 0 ? now : {} });
	if (slot.ok) {
		return Object.assign({}, slot, {
			day: index === 0 ? 'today' : (index === 1 ? 'tomorrow' : 'later'),
			dayIndex: index,
			dayLabel: day,
			reason: String(slot.reason || '').replace(/^(今天|明天)/, day),
		});
	}
	return { ok: false, error: day + '：' + (slot.error || '排满了') };
}

function pickLazySlot(dates, ask, now = {}) {
	const list = Array.isArray(dates) ? dates : [];
	if (!list.length) return Promise.resolve({ ok: false, error: '没有可查的日子' });
	const reasons = [];
	const step = (i) => Promise.resolve(ask(list[i])).then((text) => {
		const got = slotOfDay(parseRule(text), i, now);
		if (got.ok) return got;
		reasons.push(got.error);
		if (i + 1 >= list.length) {
			return { ok: false, error: '近 ' + list.length + ' 天都排满了（' + reasons.join('；') + '）' };
		}
		return step(i + 1);
	});
	return step(0);
}

function fillForm(doc, data, names) {
	var values = data || {};
	var label = names || {};
	var written = 0;
	var missing = [];
	var touchedSelect = false;
	Object.keys(values).forEach(function (name) {
		var nodes = doc.getElementsByName(name);
		if (!nodes || !nodes.length) { missing.push(name); return; }
		if (nodes[0].type === 'radio') {
			for (var i = 0; i < nodes.length; i += 1) { nodes[i].checked = (nodes[i].value === values[name]); }
			written += 1;
			return;
		}
		if (String(nodes[0].tagName || '').toLowerCase() === 'select' || String(nodes[0].type || '').indexOf('select') >= 0) {
			touchedSelect = true;
		}
		nodes[0].value = values[name];
		written += 1;
	});
	var org = doc.querySelector('[name=organize_id]');
	if (org && values.organize_id) {
		touchedSelect = true;
		var hit = null;
		for (var j = 0; j < org.options.length; j += 1) {
			if (org.options[j].value === values.organize_id) hit = org.options[j];
		}
		if (!hit) {
			var optText = label.community || values.organize_id;
			if (typeof doc.createElement === 'function') {
				hit = doc.createElement('option');
				hit.value = values.organize_id;
				hit.text = optText;
				hit.textContent = optText;
			} else if (doc.defaultView && typeof doc.defaultView.Option === 'function') {
				hit = new doc.defaultView.Option(optText, values.organize_id);
			}
			if (hit && typeof org.add === 'function') org.add(hit);
			else if (hit && typeof org.appendChild === 'function') org.appendChild(hit);
		}
		org.value = values.organize_id;
	}
	var renderArg = touchedSelect ? undefined : 'radio';
	var rendered = false;
	try {
		if (doc.defaultView && doc.defaultView.layui && doc.defaultView.layui.form) {
			if (renderArg) doc.defaultView.layui.form.render(renderArg);
			else doc.defaultView.layui.form.render();
			rendered = true;
		}
	} catch (error) { /* 沙箱/未就绪则走下面桥接 */ }
	if (!rendered) {
		var code = renderArg
			? 'try{if(typeof layui!=="undefined"&&layui&&layui.form)layui.form.render("radio");}catch(e){}'
			: 'try{if(typeof layui!=="undefined"&&layui&&layui.form)layui.form.render();}catch(e){}';
		runInDoc(doc, code);
	}
	return { written: written, missing: missing };
}

function fillIfEmpty(doc, values, names) {
	var want = values || {};
	var todo = {};
	Object.keys(want).forEach(function (name) {
		var nodes = doc.getElementsByName(name);
		if (!nodes || !nodes.length) return;
		if (nodes[0].type === 'radio') {
			var checked = false;
			for (var i = 0; i < nodes.length; i += 1) { if (nodes[i].checked) checked = true; }
			if (!checked) todo[name] = want[name];
			return;
		}
		if (!String(nodes[0].value == null ? '' : nodes[0].value).trim()) todo[name] = want[name];
	});
	if (!Object.keys(todo).length) return { written: 0, missing: [] };
	return fillForm(doc, todo, names || {});
}

function formDoc(rootDoc, depth) {
	var d = rootDoc || document;
	var level = typeof depth === 'number' ? depth : 0;
	try {
		if (d && typeof d.querySelector === 'function' && d.querySelector('[name=yy_interview_date]')) return d;
	} catch (error) { /* 顶层拿不到就往下找 */ }
	if (!d || typeof d.querySelectorAll !== 'function' || level >= 5) return null;
	var nodes = d.querySelectorAll('iframe');
	for (var i = nodes.length - 1; i >= 0; i -= 1) {
		try {
			var doc = nodes[i].contentDocument;
			if (doc) {
				var hit = formDoc(doc, level + 1);
				if (hit) return hit;
			}
		} catch (error) { /* 跨域就跳过 */ }
	}
	return null;
}

function describeForm(rootDoc, depth, indent) {
	var d = rootDoc || document;
	var level = typeof depth === 'number' ? depth : 0;
	var pad = indent || '';
	var lines = [];
	if (level === 0) {
		try {
			lines.push('顶层页面里有表单：' + (d.querySelector('[name=yy_interview_date]') ? '有' : '没有'));
		} catch (error) {
			lines.push('顶层页面读不到：' + error);
		}
	}
	if (!d || typeof d.querySelectorAll !== 'function' || level >= 4) return lines.join('\n');
	var nodes = d.querySelectorAll('iframe');
	lines.push(pad + '页面上有 ' + nodes.length + ' 个 iframe：');
	for (var i = 0; i < nodes.length; i += 1) {
		var info = pad + '  #' + i + ' class="' + String(nodes[i].className || '') + '" src="'
			+ String(nodes[i].getAttribute('src') || '') + '"';
		try {
			var doc = nodes[i].contentDocument;
			if (!doc) {
				info += ' → 拿不到 document';
				lines.push(info);
			} else {
				info += doc.querySelector('[name=yy_interview_date]') ? ' → 有表单 ✅' : ' → 进得去、但里面没有表单';
				lines.push(info);
				if (doc.querySelectorAll && doc.querySelectorAll('iframe').length) {
					lines.push(describeForm(doc, level + 1, pad + '    '));
				}
			}
		} catch (error) {
			info += ' → 跨域，拿不到';
			lines.push(info);
		}
	}
	return lines.join('\n');
}

function fillWhenReady(onReady, opts) {
	var options = opts || {};
	var left = typeof options.tries === 'number' ? options.tries : 14;
	var wait = typeof options.wait === 'number' ? options.wait : 500;
	var opened = false;
	function openInFrameTree(rootDoc, openCode, level) {
		if (!rootDoc || level > 3 || typeof rootDoc.querySelectorAll !== 'function') return false;
		var frames = rootDoc.querySelectorAll('iframe');
		for (var i = frames.length - 1; i >= 0; i -= 1) {
			try {
				var childDoc = frames[i].contentDocument;
				if (!childDoc) continue;
				var childWin = childDoc.defaultView;
				if (childWin && typeof childWin.win_pop_iframe === 'function') {
					childWin.win_pop_iframe('新增', options.form, '75%', '100%', '');
					return true;
				}
				if (runInDoc(childDoc, openCode)) {
					// 只在像列表页的 iframe 上触发一次尝试
					if (String(childDoc.location && childDoc.location.pathname || '').indexOf('Yaoyue') >= 0) return true;
				}
				if (openInFrameTree(childDoc, openCode, level + 1)) return true;
			} catch (error) { /* 跨域或未就绪 */ }
		}
		return false;
	}
	function attempt(remaining) {
		var doc = formDoc();
		if (doc) { onReady(doc); return; }
		if (!opened && options.form) {
			var openCode = 'try{if(typeof win_pop_iframe==="function")win_pop_iframe(' + JSON.stringify('新增') + ',' + JSON.stringify(String(options.form)) + ','
				+ JSON.stringify('75%') + ',' + JSON.stringify('100%') + ',' + JSON.stringify('') + ');}'
				+ 'catch(e){console.error("[邀约助手] 页面里也打不开「新增」：",e);}';
			try {
				var pw = pageWindow();
				var opener = null;
				if (pw && typeof pw.win_pop_iframe === 'function') opener = pw.win_pop_iframe;
				else if (typeof win_pop_iframe === 'function') opener = win_pop_iframe;
				if (opener) {
					opener('新增', options.form, '75%', '100%', '');
					opened = true;
					if (typeof console !== 'undefined') console.log('正在打开「新增」…');
				} else if (openInFrameTree(document, openCode, 0)) {
					opened = true;
					if (typeof console !== 'undefined') console.log('正在打开「新增」…（在子页签里打开）');
				} else if (runInPage(openCode)) {
					opened = true;
					if (typeof console !== 'undefined') console.log('正在打开「新增」…（借页面自己的手）');
				}
			} catch (error) { /* 打不开就等下一次 */ }
		}
		if (remaining <= 0) {
			if (typeof console !== 'undefined') {
				console.error('没找到表单。现场是这样的（把下面几行发回来就能定位）：');
				console.error(describeForm());
			}
			if (typeof options.onFail === 'function') options.onFail(describeForm());
			return;
		}
		setTimeout(function () { attempt(remaining - 1); }, wait);
	}
	attempt(left);
}

function dupUrl(url, n) {
	var clean = String(url == null ? '' : url).split('#')[0];
	// 把上一次挂上去的 dsh 换掉（不是叠加），其余参数原样留着
	clean = clean.replace(/([?&])dsh=[^&]*(&|$)/, function (all, head, tail) { return tail ? head : ''; }).replace(/[?&]$/, '');
	var sep = clean.indexOf('?') >= 0 ? '&' : '?';
	return clean + sep + 'dsh=' + String(n == null ? 2 : n);
}

function pageWindow() {
	try {
		if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow;
	} catch (error) { /* 没有就算了 */ }
	return window;
}

function runInDoc(doc, code) {
	try {
		if (!doc || typeof doc.createElement !== 'function') return false;
		var host = doc.head || doc.body || doc.documentElement;
		if (!host || typeof host.appendChild !== 'function') return false;
		var tag = doc.createElement('script');
		tag.textContent = String(code || '');
		host.appendChild(tag);
		if (typeof tag.remove === 'function') tag.remove();
		else if (tag.parentNode) tag.parentNode.removeChild(tag);
		return true;
	} catch (error) {
		return false;
	}
}

function runInPage(code) {
	return runInDoc(document, code);
}

function clipOf(text) {
	try {
		var data = JSON.parse(String(text == null ? '' : text));
		// ⚠️ 这里必须写**字面量**，不能换成 `CLIP_APP` / `CLIP_VERSION`：这个函数会被
		// `Function.prototype.toString()` 原样嵌进油猴脚本，到那边没有模块作用域，const 是未定义。
		// `waixuan.test.mjs` 有一条断言盯着"字面量和那两个常量一致"，改一处漏一处会立刻红。
		if (!data || data.app !== 'dsh-04-invite' || Number(data.v) !== 1) return null;
		if (!data.payload || typeof data.payload !== 'object') return null;
		return { payload: data.payload, names: data.names && typeof data.names === 'object' ? data.names : {} };
	} catch (error) {
		return null;
	}
}

function monthRange(ymInput) {
	var ym = '';
	if (ymInput instanceof Date) {
		ym = ymInput.getFullYear() + '-' + String(ymInput.getMonth() + 1).padStart(2, '0');
	} else {
		ym = String(ymInput || '').trim();
	}
	var m = /^(\d{4})-(\d{1,2})$/.exec(ym);
	if (!m) {
		var now = new Date();
		m = [null, String(now.getFullYear()), String(now.getMonth() + 1)];
	}
	var year = Number(m[1]);
	var month = Math.max(1, Math.min(12, Number(m[2])));
	var pad = function (n) { return String(n).padStart(2, '0'); };
	var lastDay = new Date(year, month, 0).getDate();
	var ymStr = String(year) + '-' + pad(month);
	var yy = String(year).slice(-2);
	var mm = pad(month);
	return {
		ym: ymStr,
		start: ymStr + '-01',
		end: ymStr + '-' + pad(lastDay),
		shortStart: yy + mm + '01',
		shortEnd: yy + mm + pad(lastDay),
	};
}

function parseListMetaFromHtml(html) {
	var src = String(html == null ? '' : html);
	var safeDecode = function (s) {
		try { return decodeURIComponent(String(s || '').replace(/\+/g, ' ')); } catch (e) { return String(s || ''); }
	};
	var meta = {
		synDataSource: 'GetListData,ViewPage.Project.PageFactory+Xianxiazp+YaoYueList,ViewPage.Project,Version=1.0.0.0,Culture=neutral,PublicKeyToken=null',
		outPara: '{}',
		outParaSign: '',
		attachFilterSql: '',
		statusField: '',
		statusValues: {},
		attendField: '',
		attendValues: {},
		interviewResultField: '',
		interviewResultValues: {},
		dateTypeField: '',
		dateTypeInterview: '',
		dateTypeTraining: '',
		dateRangeField: '',
		dateRangeSep: ' - ',
		dateStartField: '',
		dateEndField: '',
		baseDataJson: {},
	};

	var synM = /req\.synDataSource=([^&"'\s]+)/.exec(src);
	if (synM) meta.synDataSource = safeDecode(synM[1]);
	var outM = /req\.out_para=([^&"'\s]+)/.exec(src);
	if (outM) meta.outPara = safeDecode(outM[1]);
	var signM = /req\.out_para_sign=([^&"'\s]+)/.exec(src);
	if (signM) meta.outParaSign = safeDecode(signM[1]);
	var attachM = /req\.attachFilterSql=([^&"'\s]+)/.exec(src);
	if (attachM) {
		meta.attachFilterSql = safeDecode(attachM[1]);
	} else {
		var snM = /(wx_user_sn\s*=\s*'[^']+')/.exec(src);
		if (snM) meta.attachFilterSql = snM[1];
	}

	var attrOf = function (attrs, key) {
		var re = new RegExp('\\b' + key + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
		var m = re.exec(attrs || '');
		return m ? String(m[1] != null ? m[1] : (m[2] != null ? m[2] : (m[3] || ''))) : '';
	};
	var stripTags = function (s) {
		return String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
	};

	var STATUS_LABELS = ['已培训', '流失', '等待培训', '取消培训', '面试拒绝', '等待面试'];
	var selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
	var sm;
	while ((sm = selectRe.exec(src)) !== null) {
		var sAttrs = sm[1];
		var sBody = sm[2];
		var name = attrOf(sAttrs, 'name') || attrOf(sAttrs, 'id');
		if (!name) continue;
		if (!(name in meta.baseDataJson)) meta.baseDataJson[name] = '';
		var opts = [];
		var optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
		var om;
		while ((om = optRe.exec(sBody)) !== null) {
			var oVal = attrOf(om[1], 'value');
			var oText = stripTags(om[2]);
			opts.push({ value: oVal, text: oText });
		}
		var statusHits = 0;
		var statusMap = {};
		opts.forEach(function (o) {
			STATUS_LABELS.forEach(function (lbl) {
				if (o.text === lbl || (o.text.indexOf(lbl) >= 0 && !statusMap[lbl])) {
					statusMap[lbl] = o.value || o.text;
					if (o.text === lbl) statusHits += 1;
				}
			});
		});
		if (statusHits >= 2 || /status/i.test(name)) {
			if (!meta.statusField || statusHits >= 2) {
				meta.statusField = name;
				STATUS_LABELS.forEach(function (lbl) {
					if (statusMap[lbl] != null) meta.statusValues[lbl] = statusMap[lbl];
				});
			}
		}

		var hasYes = opts.some(function (o) { return o.text === '是'; });
		var hasNo = opts.some(function (o) { return o.text === '否'; });
		var ctxBefore = src.slice(Math.max(0, sm.index - 160), sm.index);
		var isAttendByHint = /attend|daomian/i.test(name)
			|| /到面|到场/.test(ctxBefore)
			|| opts.some(function (o) { return /到面|到场/.test(o.text); });
		if (hasYes && hasNo && isAttendByHint) {
			meta.attendField = name;
			opts.forEach(function (o) {
				if (o.text === '是' || o.text === '否') meta.attendValues[o.text] = o.value || o.text;
			});
		}

		var hasPassOpt = opts.some(function (o) { return o.text === '通过'; });
		var hasFailOpt = opts.some(function (o) { return o.text === '不通过'; });
		if ((hasPassOpt && hasFailOpt) || /interview_result/i.test(name)) {
			if (!meta.interviewResultField || (hasPassOpt && hasFailOpt)) {
				meta.interviewResultField = name;
				opts.forEach(function (o) {
					if (o.text === '通过' || o.text === '不通过') meta.interviewResultValues[o.text] = o.value || o.text;
				});
			}
		}

		var exactInterviewOpt = null;
		var nonReserveInterviewOpt = null;
		var fallbackInterviewOpt = null;
		var trainOpt = null;
		opts.forEach(function (o) {
			if (!exactInterviewOpt && (o.text === '面试日期' || o.text === '面试时期' || o.text === '面试时间')) exactInterviewOpt = o;
			else if (!nonReserveInterviewOpt && /面试日期|面试时期|面试时间/.test(o.text) && o.text.indexOf('预约') < 0) nonReserveInterviewOpt = o;
			else if (!fallbackInterviewOpt && /预约面试/.test(o.text)) fallbackInterviewOpt = o;
			if (!trainOpt && /培训日期|培训时期|培训时间/.test(o.text)) trainOpt = o;
		});
		var interviewOpt = exactInterviewOpt || nonReserveInterviewOpt || fallbackInterviewOpt;
		if (interviewOpt) {
			meta.dateTypeField = name;
			meta.dateTypeInterview = interviewOpt.value || interviewOpt.text;
		}
		if (trainOpt) {
			if (!meta.dateTypeField) meta.dateTypeField = name;
			meta.dateTypeTraining = trainOpt.value || trainOpt.text;
		}
	}

	var laydateElems = {};
	var layRe = /laydate\.render\s*\(\s*\{[\s\S]*?elem\s*:\s*['"](#[^'"]+)['"][\s\S]*?\}\s*\)/gi;
	var lm;
	while ((lm = layRe.exec(src)) !== null) {
		laydateElems[lm[1]] = /range\s*:/.test(lm[0]);
	}

	var dateCandidates = [];
	var inputRe = /<input\b([^>]*)>/gi;
	var im;
	while ((im = inputRe.exec(src)) !== null) {
		var iAttrs = im[1];
		var iType = attrOf(iAttrs, 'type').toLowerCase();
		if (iType === 'hidden' || iType === 'submit' || iType === 'button' || iType === 'checkbox' || iType === 'radio') continue;
		var iName = attrOf(iAttrs, 'name') || attrOf(iAttrs, 'id');
		if (!iName) continue;
		if (!(iName in meta.baseDataJson)) meta.baseDataJson[iName] = attrOf(iAttrs, 'value') || '';
		var iId = attrOf(iAttrs, 'id');
		var iPh = attrOf(iAttrs, 'placeholder');
		var iCtx = stripTags(src.slice(Math.max(0, im.index - 120), im.index));
		var isLay = Boolean(iId && Object.prototype.hasOwnProperty.call(laydateElems, '#' + iId));
		if (isLay || /date|time|rq|sj|day|ks|js/i.test(iName + ' ' + iId) || /日期|时间|区间|开始|结束|~| - /.test(iPh + ' ' + iCtx)) {
			dateCandidates.push({
				name: iName,
				id: iId,
				ph: iPh,
				ctx: iCtx,
				isLay: isLay,
				isLayRange: Boolean(iId && laydateElems['#' + iId]),
			});
		}
	}

	var startCand = null;
	var endCand = null;
	var rangeCand = null;
	dateCandidates.forEach(function (c) {
		if (!startCand && (/start|begin|s_date|s_time|date_s|time_s|from|ks|_1$|1$/i.test(c.name) || /开始/.test(c.ph + c.ctx))) startCand = c;
		else if (!endCand && (/end|stop|e_date|e_time|date_e|time_e|to|js|_2$|2$/i.test(c.name) || /结束/.test(c.ph + c.ctx))) endCand = c;
		else if (!rangeCand && (c.isLayRange || /~| - |至|区间|范围/.test(c.ph) || /range/i.test(c.name))) rangeCand = c;
	});
	if (!startCand && !endCand && !rangeCand) {
		var layNonRange = dateCandidates.filter(function (c) { return c.isLay && !c.isLayRange; });
		if (layNonRange.length === 2) {
			startCand = layNonRange[0];
			endCand = layNonRange[1];
		} else if (dateCandidates.length === 2) {
			startCand = dateCandidates[0];
			endCand = dateCandidates[1];
		}
	}
	if (startCand && endCand) {
		meta.dateStartField = startCand.name;
		meta.dateEndField = endCand.name;
	} else if (rangeCand || dateCandidates.length) {
		var chosen = rangeCand || dateCandidates[0];
		meta.dateRangeField = chosen.name;
		if (chosen.ph && chosen.ph.indexOf('~') >= 0) meta.dateRangeSep = ' ~ ';
		var sepM = /range\s*:\s*['"]([^'"]+)['"]/.exec(src);
		if (sepM) meta.dateRangeSep = sepM[1] === '~' ? ' ~ ' : (' ' + sepM[1].trim() + ' ');
	}

	return meta;
}

function buildFilterJson(meta, spec) {
	var m = meta || {};
	var s = spec || {};
	var obj = {};
	var base = m.baseDataJson || {};
	Object.keys(base).forEach(function (k) { obj[k] = ''; });

	if (s.status) {
		var stKey = m.statusField || 'status';
		var stMap = m.statusValues || {};
		obj[stKey] = stMap[s.status] != null ? stMap[s.status] : s.status;
	}
	if (s.attend) {
		var atKey = m.attendField || 'is_attend';
		var atMap = m.attendValues || {};
		obj[atKey] = atMap[s.attend] != null ? atMap[s.attend] : s.attend;
	}
	if (s.interviewResult) {
		var irKey = m.interviewResultField || 'interview_result';
		var irMap = m.interviewResultValues || {};
		obj[irKey] = irMap[s.interviewResult] != null ? irMap[s.interviewResult] : s.interviewResult;
	}
	if (s.organizeId) obj.organize_id = String(s.organizeId);
	if (s.keywords) obj.keywords = String(s.keywords);
	if (s.dateFrom || s.dateTo) {
		var from = String(s.dateFrom || s.dateTo || '');
		var to = String(s.dateTo || s.dateFrom || '');
		if (m.dateTypeField && (s.dateType || m.dateTypeInterview)) {
			obj[m.dateTypeField] = s.dateType || m.dateTypeInterview;
		}
		if (m.dateStartField && m.dateEndField) {
			obj[m.dateStartField] = from;
			obj[m.dateEndField] = to;
		} else {
			var rKey = m.dateRangeField || 'c_date';
			var sep = m.dateRangeSep || ' - ';
			obj[rKey] = from + sep + to;
		}
	}
	return obj;
}

function buildListDataUrl(meta, dataJson, extraSql, orderBy) {
	var m = meta || {};
	var baseSql = String(m.attachFilterSql || '').trim();
	var addon = String(extraSql || '').trim();
	var attachSql = baseSql;
	if (addon) {
		if (!attachSql) {
			attachSql = addon.replace(/^\s*AND\s+/i, '');
		} else if (attachSql.indexOf(addon) < 0) {
			attachSql = attachSql + ' ' + addon;
		}
	}
	var orderVal = String(orderBy || '').trim();
	var parts = [
		'req.synDataSource=' + encodeURIComponent(String(m.synDataSource || '')),
		'req.data_json=' + encodeURIComponent(JSON.stringify(dataJson || {})),
		'req.out_para=' + encodeURIComponent(String(m.outPara || '{}')),
		'req.out_para_sign=' + encodeURIComponent(String(m.outParaSign || '')),
		'req.attachFilterSql=' + encodeURIComponent(attachSql),
		'req.orderBy=' + encodeURIComponent(orderVal),
	];
	return '/Basic/Component/ListData?' + parts.join('&');
}

function formatDashboardRate(num, den) {
	if (typeof num !== 'number' || typeof den !== 'number' || !Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
		return '—';
	}
	return ((num / den) * 100).toFixed(1) + '%';
}

function summarizeDashboard(counts) {
	var c = counts || {};
	var numOrNull = function (v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; };
	var sumIfReady = function (arr) {
		var total = 0;
		for (var i = 0; i < arr.length; i += 1) {
			if (arr[i] === null) return null;
			total += arr[i];
		}
		return total;
	};
	var totalTrained = numOrNull(c.totalTrained);
	var totalLost = numOrNull(c.totalLost);
	var mTrained = numOrNull(c.monthTrained);
	var mLost = numOrNull(c.monthLost);
	var mTrainTrained = numOrNull(c.monthTrainTrained);
	var mTrainLost = numOrNull(c.monthTrainLost);
	var hasTrainSplit = c.monthTrainTrained !== undefined || c.monthTrainLost !== undefined;
	var monthJoined = hasTrainSplit ? sumIfReady([mTrainTrained, mTrainLost]) : sumIfReady([mTrained, mLost]);
	var mWaitTrain = numOrNull(c.monthWaitTrain);
	var mCancelTrain = numOrNull(c.monthCancelTrain);
	var mReject = numOrNull(c.monthReject);
	var mCrossValid = numOrNull(c.monthCrossValid);
	var mValidParts = [mTrained, mLost, mWaitTrain, mCancelTrain, mReject];
	var monthValidBase = sumIfReady(mValidParts);
	var fastValidBase = numOrNull(c.monthFastValid);
	var preferFast = c.monthValidSource === 'fast' && fastValidBase !== null;
	var effectiveValidBase = preferFast ? fastValidBase : (monthValidBase !== null ? monthValidBase : fastValidBase);
	var monthValid = effectiveValidBase === null ? null : effectiveValidBase + (mCrossValid && mCrossValid > 0 ? mCrossValid : 0);
	var monthInvalidAttend = numOrNull(c.monthInvalidAttend);
	var monthArrivedRaw = numOrNull(c.monthArrived);
	var crossDelta = mCrossValid && mCrossValid > 0 ? mCrossValid : 0;
	var monthArrived = monthArrivedRaw !== null
		? monthArrivedRaw + crossDelta
		: (monthValid !== null && monthInvalidAttend !== null ? monthValid + monthInvalidAttend : null);
	return {
		totalTrained: totalTrained,
		totalLost: totalLost,
		totalJoined: sumIfReady([totalTrained, totalLost]),
		monthTrained: mTrained,
		monthLost: mLost,
		monthTrainTrained: mTrainTrained,
		monthTrainLost: mTrainLost,
		monthWaitTrain: mWaitTrain,
		monthCancelTrain: mCancelTrain,
		monthReject: mReject,
		monthCrossValid: mCrossValid,
		monthCrossNames: Array.isArray(c.monthCrossNames) ? c.monthCrossNames : [],
		monthInvalidAttend: monthInvalidAttend,
		monthArrived: monthArrived,
		monthJoined: monthJoined,
		monthValid: monthValid,
		monthJoinRate: formatDashboardRate(monthJoined, monthValid),
		monthValidRate: formatDashboardRate(monthValid, monthArrived),
		monthValidFormula: (!preferFast && monthValidBase !== null) ? (mValidParts.join(' + ') + (mCrossValid && mCrossValid > 0 ? ' + ' + mCrossValid : '')) : '',
		dayWaiting: numOrNull(c.dayWaiting),
		dayInterviewed: numOrNull(c.dayInterviewed),
		dayValid: numOrNull(c.dayValid),
		dayInvalid: numOrNull(c.dayInvalid),
	};
}

function normalizeLogYmd(raw) {
	var m = /(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/.exec(String(raw || '').trim());
	if (!m) return '';
	var mo = m[2].length < 2 ? '0' + m[2] : m[2];
	var da = m[3].length < 2 ? '0' + m[3] : m[3];
	return m[1] + '-' + mo + '-' + da;
}

function extractLogOutParaSign(logUrl) {
	var m = /req\.out_para_sign=([a-f0-9]+)/i.exec(String(logUrl || ''));
	return m ? m[1] : '';
}

function buildLogListDataUrlWithSign(sign, id) {
	var s = String(sign || '').trim();
	var cid = String(id == null ? '' : id).trim();
	if (!s || !cid) return '';
	var ds = 'GetListData%2cViewPage.Project.PageFactory%2bXianxiazp%2bLog%2cViewPage.Project%2cVersion%3d1.0.0.0%2cCulture%3dneutral%2cPublicKeyToken%3dnull';
	var attachSql = encodeURIComponent('xianxiazp_info_id = ' + cid);
	return '/Basic/Component/ListData?req.synDataSource=' + ds
		+ '&req.data_json=%7b%7d&req.out_para=%7b%7d&req.out_para_sign=' + s
		+ '&req.attachFilterSql=' + attachSql + '&req.orderBy=';
}

function parseLogListDataUrlFromHtml(html) {
	var text = String(html || '').replace(/&amp;/g, '&');
	var m = /\/Basic\/Component\/ListData\?[^"'`\s<>]+/.exec(text);
	if (m) return m[0];
	var signM = /req\.out_para_sign=([a-f0-9]+)/i.exec(text) || /out_para_sign["'\s:=]+["']?([a-f0-9]{16,})/i.exec(text);
	var sqlM = /req\.attachFilterSql=([^&"'`\s<>]+)/i.exec(text) || /xianxiazp_info_id\s*=\s*(\d+)/i.exec(text);
	if (!signM || !sqlM) return '';
	if (sqlM[1].indexOf('=') < 0) return buildLogListDataUrlWithSign(signM[1], sqlM[1]);
	var attachSql = sqlM[1].indexOf('%') < 0 ? encodeURIComponent(sqlM[1]) : sqlM[1];
	var ds = 'GetListData%2cViewPage.Project.PageFactory%2bXianxiazp%2bLog%2cViewPage.Project%2cVersion%3d1.0.0.0%2cCulture%3dneutral%2cPublicKeyToken%3dnull';
	return '/Basic/Component/ListData?req.synDataSource=' + ds
		+ '&req.data_json=%7b%7d&req.out_para=%7b%7d&req.out_para_sign=' + signM[1]
		+ '&req.attachFilterSql=' + attachSql + '&req.orderBy=';
}

function crossMonthValidYmd(logs, monthStart) {
	var list = Array.isArray(logs) ? logs.slice() : [];
	if (!list.length || !monthStart) return '';
	var toSortKey = function (r) {
		var raw = String((r && (r.create_time || r.modify_time)) || '').trim().replace(/\//g, '-');
		var m = /(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}):(\d{1,2}))?/.exec(raw);
		if (!m) return '';
		var p = function (s) { return s.length < 2 ? '0' + s : s; };
		return m[1] + '-' + p(m[2]) + '-' + p(m[3]) + ' ' + p(m[4] || '00') + ':' + p(m[5] || '00') + ':' + p(m[6] || '00');
	};
	list.sort(function (a, b) {
		var ka = toSortKey(a);
		var kb = toSortKey(b);
		if (ka !== kb) return ka < kb ? -1 : 1;
		return Number((a && a.id) || 0) - Number((b && b.id) || 0);
	});
	var isInvalidOp = function (txt) {
		return txt === '不符合邀约' || txt.indexOf('无效') >= 0;
	};
	var isValidOp = function (txt) {
		return txt === '面试通过' || txt === '培训' || txt === '分厅' || txt === '流失'
			|| txt === '面试拒绝' || txt === '取消培训' || txt === '已培训' || txt === '等待培训';
	};
	var lastBefore = '';
	var firstValidYmd = '';
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var txt = String(r.c_type_text || '').trim();
		var ymd = normalizeLogYmd(r.create_time || r.modify_time);
		if (!ymd) continue;
		if (ymd < monthStart) {
			if (isInvalidOp(txt)) lastBefore = 'invalid';
			else if (isValidOp(txt)) lastBefore = 'valid';
		} else if (isValidOp(txt)) {
			if (!firstValidYmd) firstValidYmd = ymd;
		}
	}
	return lastBefore === 'invalid' ? firstValidYmd : '';
}

function isCrossMonthInvalidToValid(logs, monthStart) {
	return Boolean(crossMonthValidYmd(logs, monthStart));
}

function mergeCrossDatesIntoDaily(dailyMap, crossDates, ym) {
	var out = Object.assign({}, dailyMap && typeof dailyMap === 'object' ? dailyMap : {});
	var prefix = String(ym || '').trim() + '-';
	if (!/^\d{4}-\d{2}-$/.test(prefix)) return out;
	var vals = Array.isArray(crossDates)
		? crossDates
		: (crossDates && typeof crossDates === 'object' ? Object.keys(crossDates).map(function (k) { return crossDates[k]; }) : []);
	for (var i = 0; i < vals.length; i += 1) {
		var ymd = normalizeLogYmd(vals[i]);
		if (ymd && ymd.indexOf(prefix) === 0) {
			var dd = ymd.slice(prefix.length, prefix.length + 2);
			if (/^\d{2}$/.test(dd)) {
				out[dd] = (out[dd] || 0) + 1;
			}
		}
	}
	return out;
}

function collectCrossMonthCandidateIds(rows, monthStart) {
	var list = Array.isArray(rows) ? rows : [];
	var seen = {};
	var ids = [];
	if (!monthStart) return ids;
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r || r.id == null) continue;
		var id = String(r.id).trim();
		if (!id || seen[id]) continue;
		var ivYmd = normalizeLogYmd(r.interview_date);
		if (ivYmd && ivYmd < monthStart) {
			seen[id] = true;
			ids.push(id);
		}
	}
	return ids;
}

function extractCrossMonthNames(rows, ids) {
	var list = Array.isArray(rows) ? rows : [];
	var idList = Array.isArray(ids) ? ids : [];
	if (!idList.length) return [];
	var byIdMap = {};
	var clean = function (v) {
		var s = String(v == null ? '' : v).trim();
		return (s && s !== '-' && s !== '—' && s !== '--') ? s : '';
	};
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r || r.id == null) continue;
		var key = String(r.id).trim();
		if (!key || byIdMap[key]) continue;
		byIdMap[key] = clean(r.real_name) || clean(r.wechat_username) || clean(r.boss_username) || ('#' + key);
	}
	var out = [];
	for (var j = 0; j < idList.length; j += 1) {
		var cid = String(idList[j] || '').trim();
		if (cid && byIdMap[cid]) out.push(byIdMap[cid]);
	}
	return out;
}

function rowStatusText(r) {
	if (!r) return '';
	var codeToText = {
		'4': '已培训',
		'6': '流失',
		'2': '等待培训',
		'5': '取消培训',
		'3': '面试拒绝',
		'-1': '无效到面',
	};
	return String(r.status_text || '').trim() || codeToText[String(r.status)] || '';
}

function summarizeMonthRows(rows, totalCount, ym) {
	var list = Array.isArray(rows) ? rows : [];
	var counts = {
		monthTrained: 0,
		monthLost: 0,
		monthWaitTrain: 0,
		monthCancelTrain: 0,
		monthReject: 0,
		monthInvalidAttend: 0,
	};
	var validFieldMap = {
		'已培训': 'monthTrained',
		'流失': 'monthLost',
		'等待培训': 'monthWaitTrain',
		'取消培训': 'monthCancelTrain',
		'面试拒绝': 'monthReject',
	};
	var validRows = [];
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var st = rowStatusText(r);
		if (validFieldMap[st]) {
			counts[validFieldMap[st]] += 1;
			validRows.push(r);
		} else if (st === '无效到面') {
			counts.monthInvalidAttend += 1;
		}
	}
	var tc = Number(totalCount);
	counts.monthArrived = Number.isFinite(tc) && tc >= list.length ? tc : list.length;
	counts.monthInvalidAttend = Math.max(0, counts.monthArrived - validRows.length);
	counts.monthDaily = extractMonthDailyCounts(validRows, ym);
	return counts;
}

function summarizeTrainRows(rows) {
	var list = Array.isArray(rows) ? rows : [];
	var trained = 0;
	var lost = 0;
	var trainRows = [];
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var st = rowStatusText(r);
		if (st === '已培训') {
			trained += 1;
			trainRows.push(r);
		} else if (st === '流失') {
			lost += 1;
			trainRows.push(r);
		}
	}
	return {
		monthTrainTrained: trained,
		monthTrainLost: lost,
		trainRows: trainRows,
	};
}

function summarizeMonthByCommunity(monthAllRows, trainRows, crossValidIds) {
	var all = Array.isArray(monthAllRows) ? monthAllRows : [];
	var trs = Array.isArray(trainRows) ? trainRows : [];
	var crossSet = {};
	var cIds = Array.isArray(crossValidIds) ? crossValidIds : [];
	for (var ci = 0; ci < cIds.length; ci += 1) {
		var cid = String(cIds[ci] || '').trim();
		if (cid) crossSet[cid] = true;
	}
	var map = {};
	var ensure = function (row) {
		var name = String((row && (row.organize_name || row.jd_name)) || '').trim() || '未分配社区';
		if (!map[name]) {
			map[name] = { community: name, arrived: 0, passed: 0, invalid: 0, valid: 0, joined: 0 };
		}
		return map[name];
	};
	var passSet = { '已培训': true, '流失': true, '等待培训': true, '取消培训': true };
	for (var i = 0; i < all.length; i += 1) {
		var r = all[i];
		if (!r) continue;
		var bucket = ensure(r);
		var st = rowStatusText(r);
		if (passSet[st]) {
			bucket.passed += 1;
			bucket.valid += 1;
			bucket.arrived += 1;
		} else if (st === '面试拒绝') {
			bucket.valid += 1;
			bucket.arrived += 1;
		} else {
			bucket.invalid += 1;
			bucket.arrived += 1;
		}
	}
	for (var j = 0; j < trs.length; j += 1) {
		var tr = trs[j];
		if (!tr) continue;
		var tBucket = ensure(tr);
		tBucket.joined += 1;
		if (tr.id != null && crossSet[String(tr.id).trim()]) {
			tBucket.passed += 1;
			tBucket.valid += 1;
			tBucket.arrived += 1;
		}
	}
	return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
		if (b.arrived !== a.arrived) return b.arrived - a.arrived;
		if (b.valid !== a.valid) return b.valid - a.valid;
		if (b.joined !== a.joined) return b.joined - a.joined;
		return a.community < b.community ? -1 : (a.community > b.community ? 1 : 0);
	});
}

function formatMonthCommunityTsv(communityRows) {
	var rows = Array.isArray(communityRows) ? communityRows : [];
	var lines = ['社区\t职位数\t到面数\t通过\t无效\t有效\t入职'];
	var sumArrived = 0;
	var sumPassed = 0;
	var sumInvalid = 0;
	var sumValid = 0;
	var sumJoined = 0;
	for (var i = 0; i < rows.length; i += 1) {
		var r = rows[i];
		if (!r) continue;
		var arrived = Number(r.arrived || 0);
		var passed = Number(r.passed || 0);
		var invalid = Number(r.invalid || 0);
		var valid = Number(r.valid || 0);
		var joined = Number(r.joined || 0);
		sumArrived += arrived;
		sumPassed += passed;
		sumInvalid += invalid;
		sumValid += valid;
		sumJoined += joined;
		lines.push([
			String(r.community || ''),
			'',
			arrived,
			passed,
			invalid,
			valid,
			joined,
		].join('\t'));
	}
	if (lines.length > 1) {
		lines.push(['总计', '', sumArrived, sumPassed, sumInvalid, sumValid, sumJoined].join('\t'));
	}
	return lines.join('\n');
}

function summarizeDayRows(rows) {
	var list = Array.isArray(rows) ? rows : [];
	var validSet = { '已培训': true, '流失': true, '等待培训': true, '取消培训': true, '面试拒绝': true };
	var dayValid = 0;
	var dayInvalid = 0;
	var validRows = [];
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var st = rowStatusText(r);
		if (validSet[st]) {
			dayValid += 1;
			validRows.push(r);
		} else if (st === '无效到面') {
			dayInvalid += 1;
		}
	}
	return {
		dayValid: dayValid,
		dayInvalid: dayInvalid,
		dayValidBreakdown: groupBreakdown(validRows, rowStatusText),
	};
}

function mergeDayRowsIntoMonthRows(monthRows, dayIso, dayRows) {
	var target = String(dayIso || '').trim().slice(0, 10);
	var base = Array.isArray(monthRows) ? monthRows : [];
	var incoming = Array.isArray(dayRows) ? dayRows : [];
	if (!target) return base.slice();
	var out = [];
	for (var i = 0; i < base.length; i += 1) {
		var r = base[i];
		if (r && normalizeLogYmd(r.interview_date) === target) continue;
		out.push(r);
	}
	for (var j = 0; j < incoming.length; j += 1) {
		if (incoming[j]) out.push(incoming[j]);
	}
	return out;
}

function daysInMonth(ym) {
	var s = String(ym || '').trim();
	var year = 0;
	var mon = 0;
	var m = /^(\d{4})-(\d{2})$/.exec(s);
	if (m) {
		year = Number(m[1]);
		mon = Number(m[2]);
	} else if (/^\d{4}$/.test(s)) {
		year = 2000 + Number(s.slice(0, 2));
		mon = Number(s.slice(2, 4));
	}
	if (!year || mon < 1 || mon > 12) return 30;
	return new Date(year, mon, 0).getDate();
}

function extractMonthDailyCounts(rows, ym) {
	var list = Array.isArray(rows) ? rows : [];
	var prefix = String(ym || '').trim() + '-';
	var map = {};
	if (!/^\d{4}-\d{2}-$/.test(prefix)) return map;
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var rawDate = String(r.interview_date || '').trim();
		if (rawDate.indexOf(prefix) !== 0) continue;
		var dd = rawDate.slice(prefix.length, prefix.length + 2);
		if (/^\d{2}$/.test(dd)) {
			map[dd] = (map[dd] || 0) + 1;
		}
	}
	return map;
}

function buildMonthChartModel(dailyMap, ym, todayIso, goal) {
	var map = dailyMap && typeof dailyMap === 'object' ? dailyMap : {};
	var g = Number(goal);
	if (!Number.isFinite(g) || g <= 0) g = 60;
	var totalDays = daysInMonth(ym);
	var thisYm = String(todayIso || '').slice(0, 7);
	var todayDay = Number(String(todayIso || '').slice(8, 10)) || totalDays;
	var lastDay = totalDays;
	if (thisYm && ym === thisYm) lastDay = Math.min(totalDays, todayDay);
	else if (thisYm && ym > thisYm) lastDay = 0;

	var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
	var dailyPoints = [];
	var cumulativePoints = [];
	var sum = 0;
	var peakCum = 0;
	for (var d = 1; d <= lastDay; d += 1) {
		var v = Number(map[pad2(d)]) || 0;
		sum += v;
		if (sum > peakCum) peakCum = sum;
		dailyPoints.push({ day: d, value: v });
		cumulativePoints.push({ day: d, value: sum });
	}
	var hasData = Object.keys(map).some(function (k) { return Number(map[k]) > 0; });
	var dailyAvg = g / 30;
	var rounded = Math.round(dailyAvg * 10) / 10;
	var avgTxt = rounded % 1 === 0 ? String(rounded) : rounded.toFixed(1);
	var han = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
	var idx = Number(avgTxt);
	if (rounded % 1 === 0 && idx >= 1 && idx <= 10) avgTxt = han[idx];

	return {
		ym: String(ym || ''),
		goal: g,
		totalDays: totalDays,
		lastDay: lastDay,
		top: Math.max(g, peakCum),
		hasData: hasData,
		dailyPoints: dailyPoints,
		cumulativePoints: cumulativePoints,
		reference: {
			from: { day: 1, value: g / 30 },
			to: { day: totalDays, value: g },
		},
		targetLabel: '日均' + avgTxt + '人',
	};
}

function planDetailFetchPagination(arrivedCount, trainCount, maxConcurrency, maxPageSize, minPageSize) {
	var aCnt = Math.max(0, Math.floor(Number(arrivedCount) || 0));
	var tCnt = Math.max(0, Math.floor(Number(trainCount) || 0));
	var conc = Math.max(1, Math.floor(Number(maxConcurrency) || 6));
	var cap = Math.max(1, Math.floor(Number(maxPageSize) || 30));
	var floorPs = Math.min(cap, Math.max(1, Math.floor(Number(minPageSize) || 10)));

	var fitTask = function (count, slots) {
		if (count <= 0) return { pages: 0, pageSize: 0 };
		var s = Math.max(1, slots);
		var idealPs = Math.max(floorPs, Math.ceil(count / s));
		if (idealPs <= cap) {
			var p1 = Math.max(1, Math.ceil(count / idealPs));
			return { pages: p1, pageSize: idealPs };
		}
		var pages = Math.ceil(count / cap);
		var evenPs = Math.ceil(count / pages);
		return { pages: pages, pageSize: evenPs };
	};

	if (aCnt === 0 && tCnt === 0) {
		return { arrived: { pages: 0, pageSize: 0 }, train: { pages: 0, pageSize: 0 } };
	}
	if (tCnt === 0) {
		return { arrived: fitTask(aCnt, conc), train: { pages: 0, pageSize: 0 } };
	}
	if (aCnt === 0) {
		return { arrived: { pages: 0, pageSize: 0 }, train: fitTask(tCnt, conc) };
	}
	if (conc === 1) {
		return { arrived: fitTask(aCnt, 1), train: fitTask(tCnt, 1) };
	}
	var trainSlots = Math.max(1, Math.min(conc - 1, Math.round(conc * tCnt / (aCnt + tCnt))));
	var arrivedSlots = conc - trainSlots;
	return {
		arrived: fitTask(aCnt, arrivedSlots),
		train: fitTask(tCnt, trainSlots),
	};
}

function slimDetailRow(row) {
	if (!row || typeof row !== 'object') return null;
	var keys = ['id', 'status_text', 'status', 'interview_date', 'organize_name', 'jd_name', 'real_name', 'wechat_username', 'boss_username'];
	var out = {};
	for (var i = 0; i < keys.length; i += 1) {
		var k = keys[i];
		var v = row[k];
		if (v != null && v !== '') out[k] = v;
	}
	return out;
}

function buildDetailFingerprint(probe) {
	var p = probe || {};
	var head = function (row) {
		if (!row || typeof row !== 'object') return '-';
		return String(row.id != null ? row.id : '') + ':' + String(row.status != null ? row.status : (row.status_text || ''));
	};
	return [
		'a=' + (Number(p.arrivedCount) || 0) + '@' + head(p.arrivedHead),
		'p=' + (p.passCount == null ? '?' : (Number(p.passCount) || 0)),
		'r=' + (p.rejectCount == null ? '?' : (Number(p.rejectCount) || 0)),
		'tt=' + (Number(p.trainTrainedCount) || 0) + '@' + head(p.trainTrainedHead),
		'tl=' + (Number(p.trainLostCount) || 0) + '@' + head(p.trainLostHead),
	].join('|');
}

function shortPlaceName(row) {
	var r = row || {};
	var raw = String(r.jd_name || r.organize_name || '').trim();
	if (!raw) return '未填地点';
	if (raw.length > 2 && raw.slice(-2) === '基地') return raw.slice(0, -2);
	return raw;
}

function groupBreakdown(rows, keyFn) {
	var list = Array.isArray(rows) ? rows : [];
	if (!list.length) return '';
	var map = {};
	var order = [];
	for (var i = 0; i < list.length; i += 1) {
		var key = String(keyFn(list[i]) || '').trim() || '未知';
		if (!(key in map)) {
			map[key] = 0;
			order.push(key);
		}
		map[key] += 1;
	}
	order.sort(function (a, b) {
		if (map[b] !== map[a]) return map[b] - map[a];
		return 0;
	});
	return order.map(function (k) { return k + ' ' + map[k]; }).join(' + ');
}

function buildActionPayload(rowData, actionParamsAttr, attachJsonAttr) {
	var row = rowData || {};
	var out = {};
	var params = String(actionParamsAttr || '').split(',');
	for (var i = 0; i < params.length; i += 1) {
		var p = params[i].trim();
		if (!p) continue;
		var eq = p.indexOf('=');
		if (eq > 0) {
			var k = p.slice(0, eq).trim();
			var srcKey = p.slice(eq + 1).trim();
			if (k && srcKey) out[k] = row[srcKey];
		} else {
			out[p] = row[p];
		}
	}
	if (attachJsonAttr) {
		try {
			var extra = JSON.parse(String(attachJsonAttr));
			if (extra && typeof extra === 'object') {
				Object.keys(extra).forEach(function (ek) { out[ek] = extra[ek]; });
			}
		} catch (error) { /* ignore */ }
	}
	return out;
}

function listTableColumnOrder() {
	return [
		'number_code',
		'status_text',
		'organize_name',
		'real_name',
		'wechat_username',
		'boss_username',
		'interview_result_txt',
		'interviewer_feedback',
		'no_pass_reason',
		'invalid_reason_text',
		'zt_name',
		'interviewer',
		'c_date',
		'interview_date',
	];
}

function buildQuickFilterPreset(presetKey, nowDate, opts) {
	var d = nowDate instanceof Date ? nowDate : new Date();
	var o = opts || {};
	var sep = String(o.rangeSep || ' ~ ');
	var waitingStatus = String(o.waitingStatus != null && o.waitingStatus !== '' ? o.waitingStatus : '0');
	var attendYes = String(o.attendYes != null && o.attendYes !== '' ? o.attendYes : '1');
	var attendNo = String(o.attendNo != null && o.attendNo !== '' ? o.attendNo : '0');
	var trainedStatus = String(o.trainedStatus != null && o.trainedStatus !== '' ? o.trainedStatus : '4');
	var trainingDateType = String(o.trainingDateType != null && o.trainingDateType !== '' ? o.trainingDateType : '培训日期');
	var pad2 = function (n) { return (n < 10 ? '0' : '') + String(n); };
	var y = d.getFullYear();
	var m = d.getMonth() + 1;
	var day = d.getDate();
	var today = y + '-' + pad2(m) + '-' + pad2(day);
	var lastDay = daysInMonth(y + '-' + pad2(m));
	var monthStart = y + '-' + pad2(m) + '-01';
	var monthEnd = y + '-' + pad2(m) + '-' + pad2(lastDay);

	var fields = {
		organize_id: '',
		number: '',
		status: '',
		keywords: '',
		gender: '',
		post: '',
		zp_channel: '',
		is_attend: '',
		interviewer: '',
		interview_result: '',
		dateRange_type: '',
		dateRange: '',
	};

	if (presetKey === 'candidates') {
		var d10 = new Date(y, m - 1, day - 9);
		var start10 = d10.getFullYear() + '-' + pad2(d10.getMonth() + 1) + '-' + pad2(d10.getDate());
		fields.status = waitingStatus;
		fields.is_attend = attendNo;
		fields.dateRange_type = '登记日期';
		fields.dateRange = start10 + sep + today;
	} else if (presetKey === 'today_waiting') {
		fields.status = waitingStatus;
		fields.is_attend = attendYes;
	} else if (presetKey === 'today_interviewed') {
		fields.dateRange_type = '面试日期';
		fields.dateRange = today + sep + today;
	} else if (presetKey === 'today_added') {
		fields.dateRange_type = '登记日期';
		fields.dateRange = today + sep + today;
	} else if (presetKey === 'month_joined') {
		fields.dateRange_type = trainingDateType;
		fields.dateRange = monthStart + sep + monthEnd;
		fields.status = trainedStatus;
	}
	return fields;
}

function formatNumberCopyText(row, mode) {
	var clean = function (val) {
		var s = String(val == null ? '' : val).trim();
		if (!s || s === '-' || s === '—' || s === '--') return '';
		return s;
	};
	var r = row || {};
	var num = clean(r.number_code);
	if (!num) return '';
	if (mode === 'only') return num.replace(/^\d{4}-/, '');
	if (mode === 'report') {
		var who = clean(r.real_name) || clean(r.wechat_username) || clean(r.boss_username);
		return who ? (who + num) : num;
	}
	return num;
}

function parsePostCreatePayload(bodyText) {
	var raw = String(bodyText || '').trim();
	if (!raw) return null;
	var prefix = 'req.data_json=';
	var idx = raw.indexOf(prefix);
	if (idx < 0) return null;
	var jsonStr = raw.slice(idx + prefix.length);
	var ampIdx = jsonStr.indexOf('&');
	if (ampIdx >= 0) jsonStr = jsonStr.slice(0, ampIdx);
	if (jsonStr.indexOf('%7B') === 0 || jsonStr.indexOf('%7b') === 0) {
		try { jsonStr = decodeURIComponent(jsonStr); } catch (e) { /* keep raw */ }
	}
	jsonStr = jsonStr.replace(/﹠/g, '&');
	try {
		var obj = JSON.parse(jsonStr);
		if (!obj || typeof obj !== 'object') return null;
		var idVal = String(obj.id == null ? '' : obj.id).trim();
		if (idVal && idVal !== '0') return null;
		return {
			organize_id: String(obj.organize_id == null ? '' : obj.organize_id).trim(),
			boss_username: String(obj.boss_username == null ? '' : obj.boss_username).trim(),
			wechat_username: String(obj.wechat_username == null ? '' : obj.wechat_username).trim(),
			wechat_user_id: String(obj.wechat_user_id == null ? '' : obj.wechat_user_id).trim(),
			c_date: String(obj.c_date == null ? '' : obj.c_date).trim().slice(0, 10),
			yy_interview_date: String(obj.yy_interview_date == null ? '' : obj.yy_interview_date).trim().slice(0, 10),
		};
	} catch (e) {
		return null;
	}
}

function pickNewestCreatedRow(rows, criteria) {
	var list = Array.isArray(rows) ? rows : [];
	var c = criteria || {};
	var orgId = String(c.organize_id || '').trim();
	var cDate = String(c.c_date || '').trim().slice(0, 10);
	var boss = String(c.boss_username || '').trim();
	var wxName = String(c.wechat_username || '').trim();
	var wxId = String(c.wechat_user_id || '').trim();
	var hasContact = Boolean(boss || wxName || wxId);
	var best = null;
	var bestScore = -1;
	var bestId = -1;
	for (var i = 0; i < list.length; i += 1) {
		var row = list[i];
		if (!row || typeof row !== 'object') continue;
		var numCode = String(row.number_code || '').trim();
		if (!numCode) continue;
		if (orgId && String(row.organize_id == null ? '' : row.organize_id).trim() !== orgId) continue;
		var rowCDate = String(row.c_date || row.c_date_s || '').trim().slice(0, 10);
		if (cDate && rowCDate && rowCDate !== cDate) continue;
		var score = 0;
		if (wxName && String(row.wechat_username || '').trim() === wxName) score += 4;
		if (wxId && String(row.wechat_user_id || '').trim() === wxId) score += 4;
		if (boss && String(row.boss_username || '').trim() === boss) score += 4;
		if (hasContact && score <= 0) continue;
		var rowId = Number(row.id || 0);
		if (!Number.isFinite(rowId)) rowId = 0;
		if (score > bestScore || (score === bestScore && rowId > bestId)) {
			best = row;
			bestScore = score;
			bestId = rowId;
		}
	}
	return best;
}

function buildDashboardCardFilterSpec(cardKey, ctx) {
	var key = String(cardKey || '').trim();
	var c = ctx || {};
	var ym = String(c.month || '').trim();
	var day = String(c.day || '').trim();
	var sep = String(c.rangeSep || ' ~ ');
	var fields = {
		organize_id: '',
		number: '',
		status: '',
		keywords: '',
		gender: '',
		post: '',
		zp_channel: '',
		is_attend: '',
		interviewer: '',
		interview_result: '',
		dateRange_type: '',
		dateRange: '',
	};
	var extraSql = '';
	if (key === 'total-trained') {
		fields.status = '4';
	} else if (key === 'total-lost') {
		fields.status = '6';
	} else if (key === 'total-joined') {
		extraSql = 'AND status IN (4, 6)';
	} else if (key === 'month-joined') {
		var mrJ = monthRange(ym);
		fields.dateRange_type = '培训日期';
		fields.dateRange = mrJ.start + sep + mrJ.end;
		extraSql = 'AND status IN (4, 6)';
	} else if (key === 'month-valid') {
		var mrV = monthRange(ym);
		fields.dateRange_type = '面试日期';
		fields.dateRange = mrV.start + sep + mrV.end;
		extraSql = 'AND status IN (2, 3, 4, 5, 6)';
	} else if (key === 'month-arrived') {
		var mrA = monthRange(ym);
		fields.dateRange_type = '面试日期';
		fields.dateRange = mrA.start + sep + mrA.end;
	} else if (key === 'day-waiting') {
		fields.status = '0';
		fields.is_attend = '1';
	} else if (key === 'day-interviewed') {
		if (!day) return null;
		fields.dateRange_type = '面试日期';
		fields.dateRange = day + sep + day;
	} else if (key === 'day-valid') {
		if (!day) return null;
		fields.dateRange_type = '面试日期';
		fields.dateRange = day + sep + day;
		extraSql = 'AND status IN (2, 3, 4, 5, 6)';
	} else if (key === 'day-invalid') {
		if (!day) return null;
		fields.dateRange_type = '面试日期';
		fields.dateRange = day + sep + day;
		fields.status = '-1';
	} else {
		return null;
	}
	return { cardKey: key, fields: fields, extraSql: extraSql };
}

function rewriteListDataRequestParams(raw, extraSql, defaultOrderBy, forceDefaultSort) {
	var text = String(raw == null ? '' : raw);
	if (!text) return text;
	var orderVal = String(defaultOrderBy == null || defaultOrderBy === '' ? 'modify_time desc' : defaultOrderBy).trim();
	var sqlAddon = String(extraSql == null ? '' : extraSql).trim();
	var trimmed = text.trim();
	if (trimmed.charAt(0) === '{' && trimmed.charAt(trimmed.length - 1) === '}') {
		try {
			var obj = JSON.parse(trimmed);
			if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return text;
			var hasJsonListKey = Object.prototype.hasOwnProperty.call(obj, 'req.synDataSource')
				|| Object.prototype.hasOwnProperty.call(obj, 'req.attachFilterSql')
				|| Object.prototype.hasOwnProperty.call(obj, 'req.orderBy')
				|| Object.prototype.hasOwnProperty.call(obj, 'req.data_json')
				|| Object.prototype.hasOwnProperty.call(obj, 'req.pager.sortField');
			if (!hasJsonListKey) return text;
			var jsonChanged = false;
			var curJsonSort = String(obj['req.pager.sortField'] == null ? '' : obj['req.pager.sortField']).trim();
			var curJsonOrder = String(obj['req.orderBy'] == null ? '' : obj['req.orderBy']).trim();
			if (forceDefaultSort && curJsonSort) {
				obj['req.pager.sortField'] = '';
				curJsonSort = '';
				jsonChanged = true;
			}
			if (orderVal && !curJsonSort && (forceDefaultSort || !curJsonOrder)) {
				if (obj['req.orderBy'] !== orderVal) {
					obj['req.orderBy'] = orderVal;
					jsonChanged = true;
				}
			}
			if (sqlAddon && Object.prototype.hasOwnProperty.call(obj, 'req.attachFilterSql')) {
				var origJsonSql = String(obj['req.attachFilterSql'] == null ? '' : obj['req.attachFilterSql']).trim();
				if (origJsonSql.indexOf(sqlAddon) < 0) {
					obj['req.attachFilterSql'] = origJsonSql
						? (origJsonSql + ' ' + sqlAddon)
						: sqlAddon.replace(/^AND\s+/i, '');
					jsonChanged = true;
				}
			}
			return jsonChanged ? JSON.stringify(obj) : text;
		} catch (e) {
			return text;
		}
	}
	var hashIdx = text.indexOf('#');
	var hashPart = hashIdx >= 0 ? text.slice(hashIdx) : '';
	var mainText = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
	var qIdx = mainText.indexOf('?');
	var hasQ = qIdx >= 0;
	var prefix = hasQ ? mainText.slice(0, qIdx + 1) : '';
	var query = hasQ ? mainText.slice(qIdx + 1) : mainText;
	if (!query) return text;

	var decodePart = function (s) {
		try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
	};
	var pairs = query.split('&');
	var items = [];
	var orderIdx = -1;
	var sortFieldIdx = -1;
	var attachIdx = -1;
	var hasListKey = false;
	for (var i = 0; i < pairs.length; i += 1) {
		var seg = pairs[i];
		var eq = seg.indexOf('=');
		var rawK = eq >= 0 ? seg.slice(0, eq) : seg;
		var rawV = eq >= 0 ? seg.slice(eq + 1) : '';
		var k = decodePart(rawK);
		var v = decodePart(rawV);
		if (k === 'req.orderBy') orderIdx = i;
		else if (k === 'req.pager.sortField') sortFieldIdx = i;
		else if (k === 'req.attachFilterSql') attachIdx = i;
		if (k === 'req.synDataSource' || k === 'req.attachFilterSql' || k === 'req.orderBy' || k === 'req.data_json' || k === 'req.pager.sortField') {
			hasListKey = true;
		}
		items.push({ rawK: rawK, rawV: rawV, k: k, v: v, hasEq: eq >= 0, dirty: false });
	}
	if (!hasListKey) return text;

	var changed = false;
	var curSortField = sortFieldIdx >= 0 ? String(items[sortFieldIdx].v || '').trim() : '';
	var curOrderBy = orderIdx >= 0 ? String(items[orderIdx].v || '').trim() : '';
	if (forceDefaultSort && sortFieldIdx >= 0 && curSortField) {
		items[sortFieldIdx].v = '';
		items[sortFieldIdx].dirty = true;
		curSortField = '';
		changed = true;
	}
	if (orderVal && !curSortField && (forceDefaultSort || !curOrderBy)) {
		if (orderIdx >= 0) {
			if (items[orderIdx].v !== orderVal) {
				items[orderIdx].v = orderVal;
				items[orderIdx].dirty = true;
				changed = true;
			}
		} else {
			items.push({ rawK: 'req.orderBy', rawV: '', k: 'req.orderBy', v: orderVal, hasEq: true, dirty: true });
			changed = true;
		}
	}
	if (sqlAddon && attachIdx >= 0) {
		var origSql = String(items[attachIdx].v || '').trim();
		if (origSql.indexOf(sqlAddon) < 0) {
			var mergedSql = origSql
				? (origSql + ' ' + sqlAddon)
				: sqlAddon.replace(/^AND\s+/i, '');
			items[attachIdx].v = mergedSql;
			items[attachIdx].dirty = true;
			changed = true;
		}
	}
	if (!changed) return text;

	var outPairs = [];
	for (var j = 0; j < items.length; j += 1) {
		var it = items[j];
		if (!it.dirty) {
			outPairs.push(it.hasEq ? (it.rawK + '=' + it.rawV) : it.rawK);
		} else {
			outPairs.push(encodeURIComponent(it.k) + '=' + encodeURIComponent(it.v));
		}
	}
	return prefix + outPairs.join('&') + hashPart;
}

function buildMonthOffDateJoinCandidatesSql(ym) {
	var mr = monthRange(ym);
	if (!mr || !mr.start || !mr.end) return '';
	return "AND status IN (4, 6) AND modify_time >= '" + mr.start + " 00:00:00' AND modify_time <= '" + mr.end + " 23:59:59'";
}

function collectOffDateJoinCandidates(rows, ym) {
	var list = Array.isArray(rows) ? rows : [];
	var ymStr = String(ym || '').trim();
	if (!/^\d{4}-\d{2}$/.test(ymStr)) return [];
	var prefix = ymStr + '-';
	var seen = {};
	var out = [];
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r || r.id == null) continue;
		var id = String(r.id).trim();
		if (!id || seen[id]) continue;
		var st = String(r.status != null ? r.status : '').trim();
		var stTxt = String(r.status_text || '').trim();
		var isTrained = st === '4' || stTxt === '已培训';
		var isLost = st === '6' || stTxt === '流失';
		if (!isTrained && !isLost) continue;
		var modYmd = normalizeLogYmd(r.modify_time);
		if (!modYmd || modYmd.indexOf(prefix) !== 0) continue;
		var ruzhiYmd = normalizeLogYmd(r.ruzhi_date);
		if (ruzhiYmd && ruzhiYmd.indexOf(prefix) === 0) continue;
		seen[id] = true;
		var name = String(r.real_name || r.wechat_username || r.boss_username || r.number_code || ('#' + id)).trim();
		out.push({
			id: id,
			numberCode: String(r.number_code || '').trim(),
			name: name,
			statusText: stTxt || (isTrained ? '已培训' : '流失'),
			ruzhiDate: ruzhiYmd || '',
			modifyTime: String(r.modify_time || '').trim(),
		});
	}
	out.sort(function (a, b) {
		if (a.modifyTime !== b.modifyTime) return a.modifyTime > b.modifyTime ? -1 : 1;
		return Number(b.id || 0) - Number(a.id || 0);
	});
	return out;
}

function detectMonthJoinOrLostLogEvent(logs, ym) {
	var list = Array.isArray(logs) ? logs : [];
	var ymStr = String(ym || '').trim();
	if (!list.length || !/^\d{4}-\d{2}$/.test(ymStr)) return null;
	var prefix = ymStr + '-';
	var toSortKey = function (r) {
		var raw = String((r && (r.create_time || r.modify_time)) || '').trim().replace(/\//g, '-');
		var m = /(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}):(\d{1,2}))?/.exec(raw);
		if (!m) return '';
		var p = function (s) { return s.length < 2 ? '0' + s : s; };
		return m[1] + '-' + p(m[2]) + '-' + p(m[3]) + ' ' + p(m[4] || '00') + ':' + p(m[5] || '00') + ':' + p(m[6] || '00');
	};
	var best = null;
	var bestKey = '';
	var bestId = -1;
	for (var i = 0; i < list.length; i += 1) {
		var r = list[i];
		if (!r) continue;
		var ymd = normalizeLogYmd(r.create_time || r.modify_time);
		if (!ymd || ymd.indexOf(prefix) !== 0) continue;
		var txt = String(r.c_type_text || '').trim();
		var opType = '';
		if (txt === '培训' || txt === '已培训' || (txt.indexOf('培训') >= 0 && txt.indexOf('取消') < 0 && txt.indexOf('等待') < 0)) {
			opType = '培训';
		} else if (txt === '流失' || txt.indexOf('流失') >= 0) {
			opType = '流失';
		}
		if (!opType) continue;
		var sk = toSortKey(r);
		var rid = Number(r.id || 0);
		if (!best || sk > bestKey || (sk === bestKey && rid > bestId)) {
			best = { opType: opType, opDate: ymd };
			bestKey = sk;
			bestId = rid;
		}
	}
	return best;
}

function buildOffDateJoinFilterSpec(ids) {
	var list = Array.isArray(ids) ? ids : [];
	var seen = {};
	var clean = [];
	for (var i = 0; i < list.length; i += 1) {
		var s = String(list[i] == null ? '' : list[i]).trim();
		if (!/^\d+$/.test(s) || seen[s]) continue;
		seen[s] = true;
		clean.push(s);
	}
	if (!clean.length) return null;
	return {
		cardKey: 'month-offdate-joined',
		fields: {
			organize_id: '',
			number: '',
			status: '',
			keywords: '',
			gender: '',
			post: '',
			zp_channel: '',
			is_attend: '',
			interviewer: '',
			interview_result: '',
			dateRange_type: '',
			dateRange: '',
		},
		extraSql: 'AND id IN (' + clean.join(', ') + ')',
	};
}

function listRowToneOfStatus(statusText) {
	var t = String(statusText || '').replace(/\s+/g, '');
	if (!t) return '';
	if (t === '已培训' || t === '流失') return 'green';
	if (t === '等待培训' || t === '取消培训') return 'blue';
	if (t === '面试拒绝') return 'yellow';
	if (t === '不符合邀约' || t.indexOf('无效') >= 0) return 'red';
	return '';
}

function parsePostFormMetaFromHtml(html) {
	var s = String(html || '');
	var decodeEnt = function (v) {
		return String(v || '')
			.replace(/&amp;/g, '&')
			.replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'")
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&nbsp;/g, ' ');
	};
	var extractOptions = function (fieldName) {
		var reSel = new RegExp('<select\\b[^>]*\\bname\\s*=\\s*["\']?' + fieldName + '["\']?[^>]*>([\\s\\S]*?)<\\/select>', 'i');
		var m = reSel.exec(s);
		if (!m) return [];
		var body = m[1] || '';
		var out = [];
		var seen = {};
		var reOpt = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
		var om;
		while ((om = reOpt.exec(body))) {
			var attrs = om[1] || '';
			var valM = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
			var rawLabel = decodeEnt(String(om[2] || '').replace(/<[^>]+>/g, '')).trim();
			var val = valM ? decodeEnt(valM[1] != null ? valM[1] : (valM[2] != null ? valM[2] : valM[3])).trim() : rawLabel;
			if (!val || seen[val]) continue;
			if (rawLabel === '请选择' || rawLabel === '全部') continue;
			seen[val] = true;
			out.push({ value: val, label: rawLabel || val });
		}
		return out;
	};
	var extractActionUrl = function (actionName, fallbackSource) {
		var re = new RegExp('/Basic/ComponentAction/Post\\?[^"\'\\s<>)]*' + actionName + '[^"\'\\s<>)]*', 'i');
		var m = re.exec(s);
		if (m && m[0]) return decodeEnt(m[0]);
		return '/Basic/ComponentAction/Post?req.synDataSource=' + encodeURIComponent(fallbackSource);
	};
	return {
		bases: extractOptions('jd_user_sn'),
		channels: extractOptions('zp_channel'),
		posts: extractOptions('post'),
		genders: extractOptions('gender'),
		postActionUrl: extractActionUrl('PostAction', 'PostAction,ViewPage.Project.PageFactory+Xianxiazp+YaoYuePost,ViewPage.Project,Version=1.0.0.0,Culture=neutral,PublicKeyToken=null'),
		orgActionUrl: extractActionUrl('GetOragination', 'GetOragination,ViewPage.Project.PageFactory+Xianxiazp+YaoYuePost,ViewPage.Project,Version=1.0.0.0,Culture=neutral,PublicKeyToken=null'),
	};
}

function describePostFormMetaFailure(status, finalUrl, html) {
	var code = Number(status || 0);
	var url = String(finalUrl || '').trim();
	var txt = String(html == null ? '' : html);
	var hasLoginHint = (url.indexOf('/Basic/Auth/Login') >= 0 || txt.indexOf('/Basic/Auth/Login') >= 0)
		&& txt.indexOf('jd_user_sn') < 0;
	if (hasLoginHint) {
		return {
			isAuthExpired: true,
			message: '登录已过期，请重新登录' + (code ? ('（HTTP ' + code + '）') : ''),
		};
	}
	var plain = txt
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 60);
	if (code >= 400) {
		return {
			isAuthExpired: false,
			message: '拉取表单页失败（HTTP ' + code + (plain ? ('，' + plain) : '') + '）',
		};
	}
	return {
		isAuthExpired: false,
		message: '未解析到基地列表（HTTP ' + (code || 200)
			+ (plain ? ('，响应：' + plain) : '，空响应')
			+ '）',
	};
}

function shouldWarmupPostFormMeta(nextDelayMs, lastFetchedAt, nowTs, leadMs, freshMs) {
	var delay = Number(nextDelayMs);
	var lead = Number(leadMs) > 0 ? Number(leadMs) : 20000;
	var fresh = Number(freshMs) > 0 ? Number(freshMs) : (5 * 60 * 1000);
	var now = Number(nowTs) || 0;
	var fetched = Number(lastFetchedAt) || 0;
	if (!Number.isFinite(delay) || delay <= 0 || delay > lead) return false;
	if (fetched > 0 && now >= fetched && (now - fetched) < fresh) return false;
	return true;
}

function normalizeQuickFillDraft(input, defaults) {
	var src = input && typeof input === 'object' ? input : {};
	var def = defaults && typeof defaults === 'object' ? defaults : {};
	var trim = function (v) { return String(v == null ? '' : v).trim(); };
	var dateMode = trim(src.dateMode) === 'fixed' ? 'fixed' : 'auto';
	var targetDate = trim(src.targetDate).slice(0, 10);
	var draft = {
		jd_user_sn: trim(src.jd_user_sn),
		organize_id: trim(src.organize_id),
		baseName: trim(src.baseName),
		communityName: trim(src.communityName),
		zp_channel: trim(src.zp_channel || def.zp_channel || '1'),
		post: trim(src.post != null ? src.post : (def.post != null ? def.post : '')),
		gender: trim(src.gender || def.gender || '男'),
		wechat_username: trim(src.wechat_username),
		wechat_user_id: trim(src.wechat_user_id),
		boss_username: trim(src.boss_username),
		dateMode: dateMode,
		targetDate: dateMode === 'fixed' ? targetDate : '',
	};
	if (!draft.jd_user_sn) return { ok: false, draft: draft, error: '请先选择基地' };
	if (!draft.organize_id) return { ok: false, draft: draft, error: '请先选择社区' };
	if (!draft.wechat_username && !draft.wechat_user_id && !draft.boss_username) {
		return { ok: false, draft: draft, error: '微信名、微信号、BOSS 名称至少填写一项' };
	}
	if (draft.dateMode === 'fixed' && !/^\d{4}-\d{2}-\d{2}$/.test(draft.targetDate)) {
		return { ok: false, draft: draft, error: '指定日期格式不正确（需 YYYY-MM-DD）' };
	}
	return { ok: true, draft: draft, error: '' };
}

function parseQuickFillJsonInput(text) {
	var clip = clipOf(text);
	if (!clip) return null;
	var p = clip.payload || {};
	var n = clip.names || {};
	var trim = function (v) { return String(v == null ? '' : v).trim(); };
	var targetDate = trim(p.yy_interview_date).slice(0, 10);
	return {
		jd_user_sn: trim(p.jd_user_sn),
		organize_id: trim(p.organize_id),
		baseName: trim(n.base),
		communityName: trim(n.community),
		zp_channel: trim(p.zp_channel || '1'),
		post: trim(p.post),
		gender: trim(p.gender || '男'),
		wechat_username: trim(p.wechat_username),
		wechat_user_id: trim(p.wechat_user_id),
		boss_username: trim(p.boss_username),
		dateMode: 'auto',
		targetDate: /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : '',
	};
}

function buildPostActionBody(draft, slot, cDate) {
	var d = draft && typeof draft === 'object' ? draft : {};
	var s = slot && typeof slot === 'object' ? slot : {};
	var trim = function (v) { return String(v == null ? '' : v).trim(); };
	var payload = {
		id: '0',
		status: '',
		c_date: trim(cDate),
		jd_user_sn: trim(d.jd_user_sn),
		organize_id: trim(d.organize_id),
		zp_channel: trim(d.zp_channel || '1'),
		post: trim(d.post),
		gender: trim(d.gender || '男'),
		wechat_username: trim(d.wechat_username),
		wechat_user_id: trim(d.wechat_user_id),
		boss_username: trim(d.boss_username),
		yy_interview_date: trim(s.date),
		yy_hour: trim(s.hour),
		yy_min: trim(s.minute),
		yy_count: String(s.rawText || ''),
	};
	var jsonStr = JSON.stringify(payload).replace(/&/g, '﹠');
	return 'req.data_json=' + encodeURIComponent(jsonStr);
}

function isSlotFullConflictMessage(msg) {
	var t = String(msg == null ? '' : msg).trim();
	if (!t) return 'check';
	if (/(重复|已存在|已经存在|已登记|已预约过|登录|超时|权限|不能为空|必填|格式|非法|无效|不存在)/.test(t)) {
		return 'fatal';
	}
	if (/(上限|已满|约满|满员|名额|人数已|超出|不可约|时段已)/.test(t)) {
		return 'full';
	}
	return 'check';
}

function pickSlotExcludingHours(rule, dayIndex, now, excludedMap) {
	if (!rule || rule.ok === false) return slotOfDay(rule, dayIndex, now);
	var ex = excludedMap && typeof excludedMap === 'object' ? excludedMap : null;
	if (!ex || !Object.keys(ex).length) return slotOfDay(rule, dayIndex, now);
	var dateStr = String(rule.date || '').trim();
	var cap = Number(rule.cap || 0);
	var origHours = Array.isArray(rule.hours) ? rule.hours : [];
	var clonedHours = origHours.map(function (item) {
		var hh = String(item && item.hour != null ? item.hour : '').padStart(2, '0');
		var isEx = Boolean(ex[dateStr + '|' + hh] || ex['*|' + hh]);
		var cnt = Number(item && item.count != null ? item.count : 0);
		return {
			hour: hh,
			count: isEx ? Math.max(cnt, cap > 0 ? cap : 9999) : cnt,
		};
	});
	var maskedRule = {
		ok: true,
		community: rule.community,
		date: rule.date,
		from: rule.from,
		to: rule.to,
		cap: rule.cap,
		hours: clonedHours,
	};
	return slotOfDay(maskedRule, dayIndex, now);
}

function pickSlotWithDateMode(dates, ask, now, dateMode, targetDate, opts) {
	var list = Array.isArray(dates) ? dates : [];
	var o = opts && typeof opts === 'object' ? opts : {};
	var excluded = o.excludedSlotKeys && typeof o.excludedSlotKeys === 'object' ? o.excludedSlotKeys : null;
	var todayIso = list.length ? String(list[0] || '').trim() : '';
	if (String(dateMode || '') === 'fixed') {
		var td = String(targetDate || '').trim().slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(td)) {
			return Promise.resolve({ ok: false, error: '未指定有效的预约日期' });
		}
		if (todayIso && td < todayIso) {
			return Promise.resolve({ ok: false, error: '指定日期 ' + td + ' 已早于今天' });
		}
		var dayIdx = 0;
		if (todayIso && td !== todayIso) {
			var found = list.indexOf(td);
			if (found >= 0) {
				dayIdx = found;
			} else {
				var t0 = Date.parse(todayIso + 'T00:00:00Z');
				var t1 = Date.parse(td + 'T00:00:00Z');
				dayIdx = (Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0)
					? Math.round((t1 - t0) / 86400000)
					: 1;
			}
		}
		return Promise.resolve(ask(td)).then(function (txt) {
			var rule = parseRule(txt);
			if (rule && rule.ok && !rule.date) rule.date = td;
			var got = pickSlotExcludingHours(rule, dayIdx, dayIdx === 0 ? (now || {}) : {}, excluded);
			if (got && got.ok) {
				if (!got.date) got.date = td;
				got.rawText = String(txt || '');
			}
			return got;
		});
	}
	var maxDays = Number(o.maxDays) > 0 ? Math.min(list.length, Math.floor(Number(o.maxDays))) : list.length;
	var subDates = list.slice(0, maxDays);
	if (!subDates.length) return Promise.resolve({ ok: false, error: '没有可查的日子' });
	var reasons = [];
	var step = function (i) {
		var d = subDates[i];
		return Promise.resolve(ask(d)).then(function (txt) {
			var raw = String(txt || '');
			var rule = parseRule(raw);
			if (rule && rule.ok && !rule.date) rule.date = d;
			var got = pickSlotExcludingHours(rule, i, i === 0 ? (now || {}) : {}, excluded);
			if (got && got.ok) {
				if (!got.date) got.date = d;
				got.rawText = raw;
				return got;
			}
			reasons.push((got && got.error) || (dayLabel(i) + '：排满了'));
			if (i + 1 >= subDates.length) {
				return { ok: false, error: '近 ' + subDates.length + ' 天都排满了（' + reasons.join('；') + '）' };
			}
			return step(i + 1);
		});
	};
	return step(0);
}

function evaluateScheduleTask(task, nowTs, maxLateMs) {
	if (!task || task.status !== 'pending') return 'skip';
	var runAt = Number(task.runAtTs);
	var now = Number(nowTs);
	if (!Number.isFinite(runAt) || !Number.isFinite(now)) return 'skip';
	var diff = now - runAt;
	if (diff < 0) return 'wait';
	var limit = Number(maxLateMs) > 0 ? Number(maxLateMs) : 600000;
	if (diff > limit) return 'expired';
	return 'due';
}

function formatCountdown(ms) {
	var n = Number(ms);
	if (!Number.isFinite(n) || n <= 0) return '00:00:00';
	var totalSec = Math.ceil(n / 1000);
	var days = Math.floor(totalSec / 86400);
	var rem = totalSec % 86400;
	var hh = Math.floor(rem / 3600);
	var mm = Math.floor((rem % 3600) / 60);
	var ss = rem % 60;
	var pad = function (x) { return x < 10 ? ('0' + x) : String(x); };
	var hms = pad(hh) + ':' + pad(mm) + ':' + pad(ss);
	return days > 0 ? (days + '天 ' + hms) : hms;
}

function summarizeScheduleQueue(tasks, nowTs) {
	var list = Array.isArray(tasks) ? tasks : [];
	var now = Number.isFinite(Number(nowTs)) ? Number(nowTs) : 0;
	var pendingCount = 0;
	var runningCount = 0;
	var successCount = 0;
	var failedCount = 0;
	var expiredCount = 0;
	var nextTask = null;
	for (var i = 0; i < list.length; i += 1) {
		var t = list[i];
		if (!t || typeof t !== 'object') continue;
		if (t.status === 'pending') {
			pendingCount += 1;
			if (!nextTask || Number(t.runAtTs) < Number(nextTask.runAtTs)) nextTask = t;
		} else if (t.status === 'running') {
			runningCount += 1;
		} else if (t.status === 'success') {
			successCount += 1;
		} else if (t.status === 'failed') {
			failedCount += 1;
		} else if (t.status === 'expired') {
			expiredCount += 1;
		}
	}
	var nextDelayMs = nextTask ? Math.max(0, Number(nextTask.runAtTs) - now) : -1;
	return {
		pendingCount: pendingCount,
		runningCount: runningCount,
		successCount: successCount,
		failedCount: failedCount,
		expiredCount: expiredCount,
		nextTask: nextTask,
		nextDelayMs: nextDelayMs,
	};
}

function matchPlaceQuery(label, query) {
	var text = String(label == null ? '' : label).trim();
	var q = String(query == null ? '' : query).trim().toLowerCase().replace(/\s+/g, '');
	if (!q) return 100;
	if (!text) return 0;
	var lower = text.toLowerCase();
	if (lower === q) return 1000;
	if (lower.indexOf(q) === 0) return 900;
	if (lower.indexOf(q) >= 0) return 800;

	var dict = 'an:安鞍|ao:澳|ba:巴霸|bai:百白|ban:班板|bang:蚌|bao:保包宝|bei:北贝|ben:本|bi:毕|bin:滨宾|bo:播波博亳|bu:部步|'
		+ 'cang:沧|cao:曹|cha:茶|chan:禅|chang:常长昌厂场|chao:巢潮朝|chen:郴陈|cheng:成城澄|chi:池赤|chong:重崇|chu:滁楚|chuan:川传|chun:春|'
		+ 'ci:慈|cong:从|da:大达|dai:代戴|dan:丹单|dang:当|dao:岛道|de:德|deng:登|di:地第帝|dian:店电|ding:定鼎|dong:东董|du:都杜度|dui:对|'
		+ 'en:恩|er:二尔|fa:发|fan:番樊|fang:坊房方|fei:肥飞|fen:分汾|feng:丰凤奉峰风|fo:佛|fu:富福阜抚府扶|gan:赣甘|gang:港刚钢|gao:高|'
		+ 'ge:葛格|gong:拱公工宫|gu:古姑固谷|gua:瓜|guan:关官观莞馆|guang:广光|gui:贵桂归|guo:国果|ha:哈|hai:海|han:汉邗邯韩涵|hang:杭|'
		+ 'hao:豪好|he:合河菏鹤和贺|hei:黑|heng:衡横|hong:弘红洪鸿虹|hou:后候|hu:湖呼沪虎|hua:华花化|huai:淮怀|huan:环欢|huang:黄皇|hui:惠徽汇会|'
		+ 'ji:基济吉集际冀鸡即|jia:嘉佳家加|jian:建简健|jiang:江姜|jiao:焦胶交|jie:街界节|jin:金津锦进近晋|jing:京景荆经精井|jiu:九酒|ju:句居聚|'
		+ 'jun:军君|ka:卡|kai:开凯|kan:看|kang:康|kao:考|ke:科客|ken:肯|kong:空控|kou:口|ku:库|kua:跨|kuai:快|kuan:宽|kun:昆|la:拉|lai:莱来|'
		+ 'lan:兰岚蓝|lang:廊朗|lao:老劳|le:乐勒|lei:雷|li:里历丽利立理李力|lian:莲连联|liang:梁良凉|liao:聊辽|lin:临林琳|ling:陵灵岭领|'
		+ 'liu:柳六刘|long:龙隆|lou:楼娄|lu:庐卢鲁路陆鹿|luan:滦六|lun:伦|luo:洛罗|lv:吕绿|ma:马码|mai:麦买|man:满曼|mang:芒|mao:茂贸|'
		+ 'mei:梅美媒|men:门|meng:蒙梦|mi:密米|mian:绵面|miao:庙|min:民闽|ming:明名|mo:莫墨|mou:谋|mu:目木牧|na:那纳|nan:南|nei:内|'
		+ 'neng:能|ni:尼|nian:年|ning:宁凝|niu:牛|nong:农|nu:怒|nuan:暖|nv:女|ou:欧|pa:帕|pai:派|pan:盘潘|pang:庞|pao:跑|pei:培沛|'
		+ 'peng:彭蓬鹏|pi:邳皮|pian:片|piao:票|pin:品|ping:平坪萍|po:坡|pu:浦普濮蒲|qi:齐栖启期旗|qian:千潜迁前钱|qiang:强|qiao:桥乔|'
		+ 'qie:切|qin:秦钦勤|qing:青清庆轻|qiong:琼|qiu:丘秋|qu:区曲衢渠|quan:泉全|que:确|qun:群|ran:燃|rang:让|rao:饶|re:热|ren:仁人任|'
		+ 'ri:日|rong:荣融容榕|rou:柔|ru:如乳|ruan:软|rui:瑞|run:润|ruo:若|sa:萨|sai:赛|san:三|sang:桑|sao:扫|se:色|sen:森|sha:沙厦|'
		+ 'shan:山汕善陕|shang:商上尚|shao:绍韶少|she:社涉|shen:沈深申神|sheng:省盛圣胜|shi:市石十时世实师|shou:寿首|shu:蜀书树舒|shua:刷|'
		+ 'shuai:帅|shuan:栓|shuang:双|shui:水|shun:顺|shuo:硕|si:四思司斯|song:松宋|su:苏宿肃|suan:算|sui:随遂绥|sun:孙|suo:所索|'
		+ 'ta:塔|tai:泰台太|tan:潭谈坦|tang:唐塘堂|tao:桃陶|te:特|teng:滕腾|ti:体提|tian:天田|tiao:条|tie:铁|ting:厅亭停|tong:通同铜桐统|'
		+ 'tou:头|tu:图土涂|tuan:团|tui:推|tun:屯|tuo:托拓|wa:瓦|wai:外|wan:万湾皖完|wang:王望旺网|wei:潍威卫维伟未|wen:温文闻稳|weng:翁|'
		+ 'wo:沃|wu:武无芜吴五乌梧|xi:西锡溪希熙喜|xia:下厦峡夏|xian:仙咸县现先线|xiang:湘襄香乡祥向|xiao:萧孝小晓|xie:协谢|xin:新信欣鑫辛|'
		+ 'xing:兴星行形|xiong:雄|xiu:秀修|xu:徐许旭|xuan:宣轩|xue:雪学|xun:旬讯|ya:雅亚|yan:雁盐烟延严岩沿颜|yang:扬阳杨央养|yao:姚耀邀|'
		+ 'ye:业叶野|yi:怡宜义沂益伊仪一亿易|yin:银音印阴|ying:营英鹰迎影|yong:永雍|you:优友游邮|yu:于余玉郁渝榆宇御育|yuan:源园元原远院|'
		+ 'yue:越月粤悦|yun:云运韵|za:杂|zai:在载|zan:赞|zang:藏|zao:枣造|ze:泽则|zei:贼|zen:怎|zeng:增|zha:闸|zhai:寨宅|zhan:湛展站|'
		+ 'zhang:张章漳长|zhao:肇招照赵|zhe:浙哲|zhen:镇振真珍|zheng:郑正政争|zhi:直芝知智之治|zhong:中钟忠众|zhou:州周舟洲|zhu:住株珠主竹筑|'
		+ 'zhua:抓|zhuan:专转|zhuang:庄装|zhui:追|zhun:准|zhuo:卓|zi:淄自资紫子|zong:总宗综|zou:邹走|zu:组足族|zuan:钻|zui:最|zun:遵|zuo:左作座';
	var map = {};
	var parts = dict.split('|');
	for (var i = 0; i < parts.length; i += 1) {
		var p = parts[i];
		var sep = p.indexOf(':');
		if (sep <= 0) continue;
		var py = p.slice(0, sep);
		var chars = p.slice(sep + 1);
		for (var j = 0; j < chars.length; j += 1) {
			var ch = chars.charAt(j);
			if (!map[ch]) map[ch] = py;
		}
	}
	var full = '';
	var abbr = '';
	for (var k = 0; k < text.length; k += 1) {
		var c = text.charAt(k);
		var hit = map[c];
		if (hit) {
			full += hit;
			abbr += hit.charAt(0);
		} else if (/[a-z0-9]/i.test(c)) {
			var lc = c.toLowerCase();
			full += lc;
			abbr += lc;
		}
	}
	if (abbr && abbr === q) return 750;
	if (abbr && abbr.indexOf(q) === 0) return 700;
	if (full && full.indexOf(q) === 0) return 650;
	if (abbr && abbr.indexOf(q) >= 0) return 600;
	if (full && full.indexOf(q) >= 0) return 550;
	// 有序子序列模糊匹配（例如 hzsq 命中 hzbjsq）
	var isSubseq = function (hay, needle) {
		if (!hay || !needle) return false;
		var pos = 0;
		for (var x = 0; x < needle.length; x += 1) {
			var found = hay.indexOf(needle.charAt(x), pos);
			if (found < 0) return false;
			pos = found + 1;
		}
		return true;
	};
	if (isSubseq(abbr, q)) return 450;
	if (isSubseq(full, q)) return 350;
	return 0;
}

function sortPlaceOptionsWithPins(options, pinnedValues) {
	var list = Array.isArray(options) ? options : [];
	var pins = Array.isArray(pinnedValues) ? pinnedValues : [];
	var pinRank = {};
	for (var i = 0; i < pins.length; i += 1) {
		var pv = String(pins[i] == null ? '' : pins[i]).trim();
		if (pv && pinRank[pv] == null) pinRank[pv] = i;
	}
	var pinned = [];
	var rest = [];
	for (var j = 0; j < list.length; j += 1) {
		var it = list[j];
		if (!it || !String(it.value || '').trim()) continue;
		var v = String(it.value).trim();
		var item = { value: v, label: String(it.label || v).trim(), pinned: pinRank[v] != null };
		if (item.pinned) pinned.push(item);
		else rest.push(item);
	}
	pinned.sort(function (a, b) { return pinRank[a.value] - pinRank[b.value]; });
	return pinned.concat(rest);
}

function cycleNextOptionValue(options, currentValue) {
	var list = Array.isArray(options) ? options : [];
	if (!list.length) return '';
	var cur = String(currentValue == null ? '' : currentValue).trim();
	var idx = -1;
	for (var i = 0; i < list.length; i += 1) {
		if (String(list[i].value || '').trim() === cur) {
			idx = i;
			break;
		}
	}
	var nextIdx = idx < 0 ? 0 : ((idx + 1) % list.length);
	return String(list[nextIdx].value || '').trim();
}

	/* ==================================================================
	 * 01 env/net —— 对外提供：siteOrigin · toAbsUrl · xhrFallback · siteFetch
	 * ================================================================== */

	function siteOrigin() {
		try {
			if (window.location && window.location.origin && window.location.origin !== 'null') return String(window.location.origin);
		} catch (e) { /* ignore */ }
		try {
			if (window.location && window.location.host) {
				return String(window.location.protocol || 'http:') + '//' + String(window.location.host);
			}
		} catch (e) { /* ignore */ }
		try {
			var href = String((window.location && window.location.href) || (typeof document !== 'undefined' && document.URL) || '');
			var m = /^(https?:\/\/[^/?#]+)/i.exec(href);
			if (m) return m[1];
		} catch (e) { /* ignore */ }
		return typeof WX_BASE === 'string' && WX_BASE ? WX_BASE : 'http://wx.qgxkt.doupeixun.cn';
	}

	/** 把站点相对路径统一补全为绝对 URL，避免 Firefox / Greasemonkey 沙箱 `fetch('/...')` 报 is not a valid URL。 */
	function toAbsUrl(u) {
		var s = String(u == null ? '' : u);
		if (!s || /^https?:\/\//i.test(s)) return s;
		var base = siteOrigin().replace(/\/+$/, '');
		return base + (s.charAt(0) === '/' ? s : '/' + s);
	}

	function xhrFallback(absUrl, opts) {
		if (typeof XMLHttpRequest !== 'function') {
			return Promise.reject(new Error('当前环境既不支持 fetch 也不支持 XMLHttpRequest'));
		}
		var o = opts || {};
		var method = String(o.method || 'GET').toUpperCase();
		return new Promise(function (resolve, reject) {
			try {
				var xhr = new XMLHttpRequest();
				xhr.__dshInternal = true;
				xhr.open(method, absUrl, true);
				if (o.credentials === 'include' || o.credentials === 'same-origin') {
					xhr.withCredentials = true;
				}
				var hdrs = o.headers || {};
				Object.keys(hdrs).forEach(function (k) {
					try { xhr.setRequestHeader(k, String(hdrs[k])); } catch (e) { /* ignore */ }
				});
				xhr.onload = function () {
					var bodyText = String(xhr.responseText || '');
					resolve({
						ok: xhr.status >= 200 && xhr.status < 300,
						status: xhr.status,
						url: String(xhr.responseURL || absUrl || ''),
						text: function () { return Promise.resolve(bodyText); },
						json: function () {
							return Promise.resolve().then(function () { return JSON.parse(bodyText); });
						},
					});
				};
				xhr.onerror = function () { reject(new Error('网络请求失败')); };
				xhr.ontimeout = function () { reject(new Error('请求超时')); };
				xhr.send(o.body == null ? null : o.body);
			} catch (err) {
				reject(err);
			}
		});
	}

	/** 兼容 Edge/Chrome Tampermonkey（同世界原生 fetch）与 Firefox Greasemonkey（Xray 沙箱绝对 URL fetch / XHR 回退）。 */
	function siteFetch(url, opts) {
		var abs = toAbsUrl(url);
		var f = nativeFetch || (typeof fetch === 'function' ? fetch : null);
		if (!f) return xhrFallback(abs, opts);
		var shouldFallbackXhr = function (err) {
			if (typeof XMLHttpRequest !== 'function') return false;
			var msg = String(err && err.message || err || '');
			return (err && err.name === 'TypeError') || /valid URL|Permission denied|Xray|network/i.test(msg);
		};
		try {
			return Promise.resolve(f(abs, opts)).catch(function (err) {
				if (typeof fetch === 'function' && f !== fetch) {
					return Promise.resolve(fetch(abs, opts)).catch(function (err2) {
						if (shouldFallbackXhr(err2)) return xhrFallback(abs, opts);
						throw err2;
					});
				}
				if (shouldFallbackXhr(err)) return xhrFallback(abs, opts);
				throw err;
			});
		} catch (err) {
			if (typeof fetch === 'function' && f !== fetch) {
				try { return Promise.resolve(fetch(abs, opts)); } catch (err2) {
					if (shouldFallbackXhr(err2)) return xhrFallback(abs, opts);
					return Promise.reject(err2);
				}
			}
			if (shouldFallbackXhr(err)) return xhrFallback(abs, opts);
			return Promise.reject(err);
		}
	}

	/* ==================================================================
	 * 02 utils —— 对外提供：topDoc · isTopFrame · byId · closestByClass · ensureStyle ·
	 *   setClassFlag · isBtnDisabled · currentPath · lsGet/lsSet/lsJson · readCookie ·
	 *   currentUserName · pad2 · isoOf · today · PAGE_SET_SNIPPET
	 * ================================================================== */

	function pad2(n) { return String(n).padStart(2, '0'); }
	function isoOf(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
	function today() { return isoOf(new Date()); }

	/** 优先取同源顶层 document（用于提示条和粘贴弹窗居中展示），拿不到就退回当前 document。 */
	function topDoc() {
		try {
			if (window.top && window.top.document && window.top.document.body) return window.top.document;
		} catch (error) { /* 跨域退回当前 */ }
		return document;
	}

	function isTopFrame() {
		try { return window.self === window.top; } catch (error) { return false; }
	}

	/** 按 id 取元素（`doc` 可能是任何 document；取不到就回 null，别抛）。 */
	function byId(doc, id) {
		try { return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null; } catch (error) { return null; }
	}

	function readCookie(name) {
		try {
			var raw = String(document.cookie || '');
			if (!raw) return '';
			var parts = raw.split(';');
			for (var i = 0; i < parts.length; i += 1) {
				var pair = parts[i].trim();
				if (pair.indexOf(name + '=') === 0) return pair.slice(name.length + 1);
			}
		} catch (error) { /* ignore */ }
		return '';
	}

	function currentUserName() {
		var raw = readCookie('cook_user_name') || readCookie('cook_user_username') || '';
		if (!raw) return '';
		try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch (error) { return raw; }
	}

	function setClassFlag(el, cls, on) {
		if (!el) return;
		var cur = String(el.className || '');
		var re = new RegExp('(?:^|\\s)' + cls + '(?=\\s|$)', 'g');
		var has = re.test(cur);
		if (on && !has) el.className = cur ? (cur + ' ' + cls) : cls;
		else if (!on && has) el.className = cur.replace(re, ' ').replace(/\s+/g, ' ').trim();
	}

	/* ==================================================================
	 * 03 feedback —— 对外提供：toast · showCopyPop · copyTextFallback
	 * ================================================================== */

	var tip = null;
	function toast(text, bad) {
		console.log('[邀约助手] ' + text);
		// 仅保留异常/阻断类红字提示（bad=true），取消右下角普通黑色状态说明弹窗，避免遮挡与打扰
		if (!bad) return;
		var hostDoc = topDoc();
		var hostBody = hostDoc && hostDoc.body;
		if (!hostBody) return;
		if (!tip || tip.ownerDocument !== hostDoc) {
			tip = hostDoc.createElement('div');
			tip.id = 'dsh-wx-tip';
			tip.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:99999;max-width:340px;padding:10px 13px;'
				+ 'border-radius:8px;color:#fff;font-size:12px;line-height:1.7;white-space:pre-wrap;box-shadow:0 4px 16px rgba(0,0,0,.35)';
			hostBody.appendChild(tip);
		}
		tip.textContent = text;
		tip.style.background = 'rgba(150,30,30,.96)';
		tip.style.display = 'block';
		window.clearTimeout(tip.__hide);
		tip.__hide = window.setTimeout(function () { tip.style.display = 'none'; }, 12000);
	}

	function currentPath() {
		try {
			var loc = (window && window.location) || (typeof location !== 'undefined' ? location : null);
			return String(loc && loc.pathname || '');
		} catch (e) { return ''; }
	}

	function isBtnDisabled(btn) {
		return Boolean(btn && btn.disabled) || String(btn && btn.className || '').indexOf('layui-btn-disabled') >= 0;
	}

	function ensureStyle(id, css) {
		if (byId(document, id)) return;
		var host = document.head || document.body || document.documentElement;
		if (!host || typeof host.appendChild !== 'function') return;
		var style = document.createElement('style');
		style.id = id;
		style.textContent = css;
		try { host.appendChild(style); } catch (e) { /* ignore */ }
	}

	function lsGet(key, fallback) {
		try {
			if (!window.localStorage || typeof window.localStorage.getItem !== 'function') return fallback;
			var v = window.localStorage.getItem(key);
			return v == null ? fallback : v;
		} catch (e) { return fallback; }
	}

	function lsSet(key, val) {
		try {
			if (!window.localStorage || typeof window.localStorage.setItem !== 'function') return false;
			window.localStorage.setItem(key, String(val));
			return true;
		} catch (e) { return false; }
	}

	function lsJson(key, fallback) {
		var raw = lsGet(key, null);
		if (!raw) return fallback;
		try {
			var parsed = JSON.parse(raw);
			return parsed == null ? fallback : parsed;
		} catch (e) { return fallback; }
	}

	var PAGE_SET_SNIPPET = 'if(window.page&&window.page[k]){if(typeof window.page[k].set==="function"){window.page[k].set(v);}else{window.page[k].value=v;}}';

	function closestByClass(el, cls, stopAt) {
		var cur = el;
		while (cur && cur !== stopAt) {
			if (String(cur.className || '').indexOf(cls) >= 0) return cur;
			cur = cur.parentElement || cur.parentNode;
		}
		return null;
	}

	function showCopyPop(text, x, y) {
		if (!document.body) return;
		var old = byId(document, 'dsh-copy-pop');
		if (old && old.parentNode) old.parentNode.removeChild(old);
		var pop = document.createElement('div');
		pop.id = 'dsh-copy-pop';
		pop.textContent = text;
		var left = Math.max(8, Math.min(Number(x || 0) + 10, (window.innerWidth || 1000) - 180));
		var top = Math.max(8, Number(y || 0) - 26);
		pop.style.left = left + 'px';
		pop.style.top = top + 'px';
		document.body.appendChild(pop);
		window.setTimeout(function () {
			if (pop.parentNode) pop.parentNode.removeChild(pop);
		}, 900);
	}

	function copyTextFallback(text) {
		if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
			try {
				navigator.clipboard.writeText(text).catch(function () { /* ignore */ });
				return true;
			} catch (e) { /* fallback */ }
		}
		if (!document || !document.body || typeof document.createElement !== 'function') return false;
		var ta = null;
		try {
			ta = document.createElement('textarea');
			ta.value = text;
			ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
			document.body.appendChild(ta);
			if (typeof ta.focus === 'function') ta.focus();
			if (typeof ta.select === 'function') ta.select();
			var copied = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
			if (ta.parentNode) ta.parentNode.removeChild(ta);
			return copied;
		} catch (e) {
			if (ta && ta.parentNode) {
				try { ta.parentNode.removeChild(ta); } catch (e2) { /* ignore */ }
			}
			return false;
		}
	}

	function showAutoCopyBanner(fullCode, shortCode, copied) {
		var d = topDoc();
		if (!d || !d.body || typeof d.createElement !== 'function') return;
		var old = byId(d, 'dsh-auto-copy-toast');
		if (old && old.parentNode) old.parentNode.removeChild(old);
		var bar = d.createElement('div');
		bar.id = 'dsh-auto-copy-toast';
		bar.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;'
			+ 'display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;'
			+ 'font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
			+ 'box-shadow:0 8px 24px rgba(15,23,42,.18);'
			+ (copied
				? 'background:#ecfdf5;color:#047857;border:1px solid #6ee7b7;'
				: 'background:#eff6ff;color:#1d4ed8;border:1px solid #93c5fd;cursor:pointer;');
		bar.textContent = copied
			? ('已新增 ' + fullCode + ' · 已复制序号 ' + shortCode)
			: ('已新增 ' + fullCode + ' · 点此复制 ' + shortCode);
		if (!copied) {
			bar.addEventListener('click', function () {
				if (copyTextFallback(shortCode)) {
					bar.style.background = '#ecfdf5';
					bar.style.color = '#047857';
					bar.style.borderColor = '#6ee7b7';
					bar.style.cursor = 'default';
					bar.textContent = '已复制序号 ' + shortCode;
					window.setTimeout(function () {
						if (bar.parentNode) bar.parentNode.removeChild(bar);
					}, 1400);
				}
			});
		}
		d.body.appendChild(bar);
		window.setTimeout(function () {
			if (bar.parentNode) bar.parentNode.removeChild(bar);
		}, copied ? 2800 : 12000);
	}

	/* ==================================================================
	 * 04 tabs —— 对外提供：open* · duplicate · mountTabs · 拖拽/重命名 · header 观察器
	 * ================================================================== */

	function tabStrip() { return byId(document, 'LAY_app_tabs'); }
	function tabHeader() { return document.getElementById('LAY_app_tabsheader'); }

	function tabOf(node) {
		if (!node || !node.getAttribute) return null;
		var url = node.getAttribute('lay-id') || '';
		if (!url) return null;
		var span = node.querySelector ? node.querySelector('span') : null;
		var title = String((span ? span.textContent : node.textContent) || '').replace(/\s+/g, ' ').trim() || '页面';
		return { url: url, title: title };
	}

	function activeTab() {
		var header = tabHeader();
		if (!header) return null;
		return tabOf(header.querySelector('li.layui-this')) || tabOf(header.querySelector('li'));
	}

	/** 副本叫什么：页签01、页签02……（编号取"当前没用着的最小的那个"）。 */
	function nextLabel(baseUrl) {
		var header = tabHeader();
		var usedName = {};
		var usedUrl = {};
		if (header) {
			Array.prototype.slice.call(header.querySelectorAll('li')).forEach(function (li) {
				var span = li.querySelector ? li.querySelector('span') : null;
				var label = String((span ? span.textContent : li.textContent) || '').replace(/\s+/g, '');
				var m = /^页签(\d+)/.exec(label);
				if (m) usedName[Number(m[1])] = true;
				usedUrl[String(li.getAttribute('lay-id') || '')] = true;
			});
		}
		var n = 1;
		while (usedName[n] || usedUrl[dupUrl(baseUrl, n)]) n += 1;
		return n;
	}

	function labelOf(n) { return '页签' + (n < 10 ? '0' + String(n) : String(n)); }

	/** ① 直接调网站自己的入口（页面上下文里能读到 layui 时） */
	function openByLayui(url, title) {
		try {
			var w = pageWindow();
			if (w && w.layui && w.layui.use) {
				w.layui.use('index', function () {
					var mod = w.layui && w.layui.index;
					if (mod && mod.openTabsPage) mod.openTabsPage(url, title);
				});
				return true;
			}
		} catch (error) { /* 交给下面两条 */ }
		return false;
	}

	/** ② 借页面的手调（火狐或 Edge 隔离沙箱里读不到 layui 时） */
	function openViaPage(url, title) {
		return runInPage('(function(){try{if(typeof layui!=="undefined"&&layui&&layui.use){layui.use("index",function(){if(layui.index&&layui.index.openTabsPage)layui.index.openTabsPage('
			+ JSON.stringify(url) + ',' + JSON.stringify(title) + ');});}}'
			+ 'catch(e){console.error("[邀约助手] 页面里也开不出页签：",e);}})();');
	}

	/** ③ 最后一条退路：照它 lib/index.js 的做法自己拼一个页签（同样在页面里跑） */
	function openManually(url, title) {
		return runInPage('(function(){try{'
			+ 'var b=document.getElementById("LAY_app_body");'
			+ 'if(!b||typeof layui==="undefined"||!layui||!layui.element)throw new Error("没有页签容器或 layui");'
			+ 'var d=document.createElement("div");d.className="layadmin-tabsbody-item layui-show";'
			+ 'var f=document.createElement("iframe");f.setAttribute("frameborder","0");'
			+ 'f.className="layadmin-iframe";f.src=' + JSON.stringify(url) + ';'
			+ 'd.appendChild(f);b.appendChild(d);'
			+ 'layui.element.tabAdd("layadmin-layout-tabs",{title:"<span>"+' + JSON.stringify(title) + '+"</span>",id:'
			+ JSON.stringify(url) + '});'
			+ 'layui.element.tabChange("layadmin-layout-tabs",' + JSON.stringify(url) + ');'
			+ '}catch(e){console.error("[邀约助手] 自己拼页签也失败了：",e);}})();');
	}

	function openAsTab(url, title) {
		return openByLayui(url, title) || openViaPage(url, title);
	}

	function tabCount() {
		var header = tabHeader();
		return header ? header.querySelectorAll('li').length : 0;
	}

	/** 核对页签到底开出来没有；没开出来就尝试自己拼一个，再不行如实提示。 */
	function verifyOpened(url, title, before, round) {
		window.setTimeout(function () {
			if (tabCount() > before) {
				console.log('[邀约助手] 页签开出来了：' + title + '（' + url + '）');
				return;
			}
			if (round === 0) {
				console.log('[邀约助手] 网站的页签模块没反应，换成自己拼一个：' + url);
				openManually(url, title);
				verifyOpened(url, title, before, 1);
				return;
			}
			console.log('[邀约助手] 页签没开出来。打一行 __dshWxDiag() 看现场。');
			toast('页签没开出来（网站的页签模块没响应）—— 先用浏览器的多标签页顶着吧', true);
		}, round === 0 ? 700 : 1000);
	}

	function hideElementImportant(el) {
		if (!el || !el.style) return;
		try {
			if (typeof el.style.setProperty === 'function') el.style.setProperty('display', 'none', 'important');
			else el.style.display = 'none';
		} catch (error) { el.style.display = 'none'; }
	}

	function isHomeTabLi(li) {
		if (!li) return false;
		var id = String(li.getAttribute ? (li.getAttribute('lay-id') || '') : '');
		return id === 'home/console.html' || Boolean(li.querySelector && li.querySelector('.layui-icon-home'));
	}

	function duplicate(node) {
		var tab = tabOf(node) || activeTab();
		if (!tab) { toast('没找到页签：这个按钮要在有页签条的那一层用', true); return; }
		if ((node && isHomeTabLi(node)) || tab.url === 'home/console.html') {
			toast('主页不支持复制副本', true);
			return;
		}
		var base = String(tab.url).split('?')[0];
		var n = nextLabel(base);
		var url = dupUrl(tab.url, n);
		var title = labelOf(n);
		var before = tabCount();
		openAsTab(url, title);
		verifyOpened(url, title, before, 0);
	}

	function ensureMainCompactStyles() {
		ensureStyle('dsh-main-compact-styles', ''
			+ '.header{height:44px!important;padding:0 20px 0 0!important}'
			+ '.header-left{height:44px!important;flex:none!important}'
			+ '.header-nav-controls{margin-left:14px!important;gap:10px!important}'
			+ '.header-right{flex:none!important;gap:14px!important}'
			+ '.header-avatar{width:30px!important;height:30px!important;font-size:14px!important}'
			+ '.nav-control-btn{width:28px!important;height:28px!important;font-size:15px!important}'
			+ '.sidebar-logo{height:44px!important;margin-bottom:4px!important}'
			+ '.sidebar-section{max-height:calc(100vh - 44px - 40px)!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs{position:relative!important;top:auto!important;left:auto!important;right:auto!important;flex:1 1 auto!important;min-width:0!important;width:auto!important;height:44px!important;line-height:44px!important;margin:0 12px 0 14px!important;padding:0 74px 0 0!important;background:transparent!important;box-shadow:none!important;border-left:1px solid rgba(148,163,184,.28)!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs.sidebar-collapsed{left:auto!important;width:auto!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layadmin-tabs-control{width:36px!important;height:44px!important;line-height:44px!important;border-left:1px solid rgba(148,163,184,.2)!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layui-tab-title{height:44px!important;background:transparent!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layui-tab-title li{height:44px!important;line-height:44px!important;border-right:1px solid rgba(148,163,184,.2)!important;color:#475569!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layui-tab-title li.layui-this,#LAY_app_tabs.dsh-merged-tabs .layui-tab-title li:hover{background:rgba(255,255,255,.72)!important;color:#1e293b!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layadmin-tabs-select.layui-nav .layui-nav-item,#LAY_app_tabs.dsh-merged-tabs .layadmin-tabs-select.layui-nav .layui-nav-item>a{line-height:44px!important;height:44px!important}'
			+ '#LAY_app_tabs.dsh-merged-tabs .layadmin-tabs-select.layui-nav .layui-nav-child{top:44px!important}'
			+ '.layui-layout-admin .layui-body{top:44px!important}'
			+ '#header-phone-btn{display:none!important}');
	}

	function mountTabs() {
		var strip = tabStrip();
		if (!strip) return false;
		ensureMainCompactStyles();
		// 隐藏页签条左右翻页箭头（`<<`/`>>`：顶栏刷新左侧已有收起侧边栏；`>` 会与「＋」重合）
		hideElementImportant(strip.querySelector ? strip.querySelector('.layadmin-tabs-control.layui-icon-prev') : null);
		hideElementImportant(strip.querySelector ? strip.querySelector('.layadmin-tabs-control.layui-icon-next') : null);

		// 将 /Home/Main 顶部两栏合并为单栏：把 #LAY_app_tabs 移入 .header 中间（.header-left 与 .header-right 之间）
		var headerBar = document.querySelector ? document.querySelector('.header') : null;
		var headerRight = headerBar && headerBar.querySelector ? headerBar.querySelector('.header-right') : null;
		var merged = false;
		if (headerBar && typeof headerBar.insertBefore === 'function') {
			merged = true;
			if (strip.parentNode !== headerBar) {
				try { headerBar.insertBefore(strip, headerRight || null); } catch (e) { /* ignore */ }
			}
			setClassFlag(strip, 'dsh-merged-tabs', true);
		}
		try {
			if (strip.style) {
				strip.style.paddingLeft = '0';
				strip.style.paddingRight = '74px';
			}
		} catch (error) { /* ignore */ }

		// A1：每次打开或刷新 /Home/Main 默认折叠左侧边栏（用户仍可手动点按钮展开/收起）
		var nativeSidebarBtn = byId(document, 'toggle-sidebar-btn');
		if (nativeSidebarBtn && !nativeSidebarBtn.__dshSyncHooked) {
			nativeSidebarBtn.__dshSyncHooked = true;
			nativeSidebarBtn.addEventListener('click', function () {
				window.setTimeout(drawDashboardChart, 220);
			});
			try {
				var curSb = document.querySelector ? document.querySelector('.sidebar') : null;
				var alreadyCollapsed = Boolean(curSb && String(curSb.className || '').indexOf('collapsed') >= 0);
				if (!alreadyCollapsed && typeof nativeSidebarBtn.click === 'function') {
					nativeSidebarBtn.click();
				}
			} catch (e) { /* ignore */ }
		}

		var header = tabHeader();
		// 小房子图标直接移到顶栏「刷新」右侧，并绑定为「主页仪表盘」
		bindNativeHomeTab(header);

		if (!strip.querySelector('.dsh-dup-tab')) {
			var btn = document.createElement('div');
			btn.className = 'layui-icon layadmin-tabs-control dsh-dup-tab';
			btn.title = '复制这个页签（同一个页面可以开多个，各自设筛选条件）';
			btn.textContent = '＋';
			btn.style.cssText = 'right:36px;font-family:inherit;font-size:17px;font-weight:700;line-height:' + (merged ? '44px' : '36px') + ';cursor:pointer;';
			btn.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); duplicate(null); });
			strip.appendChild(btn);
			if (header && !header.__dshCtxBound) {
				header.__dshCtxBound = true;
				header.addEventListener('contextmenu', function (event) {
					var li = closestLi(event && event.target);
					if (!li) return;
					event.preventDefault();
					duplicate(li);
					return false;
				});
			}
			console.log('[邀约助手] 页签条上的「＋」挂好了：点它复制当前页签，或在某个页签上点右键');
		}
		var rmSelectors = ['.dsh-home-tab', '.dsh-paste-tab', '.dsh-multi-tab'];
		for (var ri = 0; ri < rmSelectors.length; ri += 1) {
			var oldCtrl = strip.querySelector ? strip.querySelector(rmSelectors[ri]) : null;
			if (oldCtrl && oldCtrl.parentNode) oldCtrl.parentNode.removeChild(oldCtrl);
		}
		if (header) setupTabInteractions(header);
		var oldBar = byId(document, 'dsh-wx-standalone-bar');
		if (oldBar && oldBar.parentNode) oldBar.parentNode.removeChild(oldBar);
		return true;
	}

	/* ==================================================================
	 * 页签拖拽调序 & 双击重命名
	 * ================================================================== */

	function closestLi(node) {
		var el = node && node.nodeType === 1 ? node : (node && node.parentElement);
		if (!el) return null;
		if (typeof el.closest === 'function') return el.closest('li');
		while (el && el.tagName && String(el.tagName).toLowerCase() !== 'li') el = el.parentElement || el.parent;
		return el || null;
	}

	function isCloseIcon(node) {
		var el = node && node.nodeType === 1 ? node : (node && node.parentElement);
		return Boolean(el && String(el.className || '').indexOf('layui-tab-close') >= 0);
	}

	function ensureTabAttrs(header) {
		if (!header || typeof header.querySelectorAll !== 'function') return;
		var lis = header.querySelectorAll('li');
		for (var i = 0; i < lis.length; i += 1) {
			var li = lis[i];
			try {
				li.draggable = true;
				if (!li.title) li.title = '双击重命名 · 拖拽调序 · 右键复制';
			} catch (error) { /* ignore */ }
		}
	}

	function bodyItemsOf(appBody) {
		var items = [];
		if (!appBody || !appBody.children) return items;
		for (var i = 0; i < appBody.children.length; i += 1) {
			var child = appBody.children[i];
			if (String(child.className || '').indexOf('layadmin-tabsbody-item') >= 0) items.push(child);
		}
		return items;
	}

	function moveDomNode(parent, moving, ref) {
		if (!parent || !moving) return;
		if (typeof parent.moveBefore === 'function') {
			try { parent.moveBefore(moving, ref || null); return; } catch (error) { /* fallback */ }
		}
		parent.insertBefore(moving, ref || null);
	}

	function beginRenameTab(li) {
		if (!li || !li.querySelector) return;
		var lid = String(li.getAttribute ? (li.getAttribute('lay-id') || '') : '');
		if (isHomeTabLi(li) && !li.querySelector('span')) return;
		if (li.querySelector('.dsh-tab-rename-input')) return;
		var span = li.querySelector('span');
		if (!span) {
			span = document.createElement('span');
			span.textContent = '页签';
			li.insertBefore(span, li.firstChild || null);
		}
		var oldText = String(span.textContent || '').trim() || '页签';
		var input = document.createElement('input');
		input.type = 'text';
		input.className = 'dsh-tab-rename-input';
		input.value = oldText;
		input.style.cssText = 'width:' + Math.max(58, Math.min(140, oldText.length * 14 + 22)) + 'px;'
			+ 'height:22px;padding:0 5px;margin:0 2px;font-size:12px;border:1px solid #0a7;border-radius:3px;outline:none;vertical-align:middle;';
		span.style.display = 'none';
		li.insertBefore(input, span);
		var done = false;
		function finish(commit) {
			if (done) return;
			done = true;
			var next = commit ? String(input.value || '').trim() : '';
			if (next) span.textContent = next;
			span.style.display = '';
			if (input.parentNode) input.parentNode.removeChild(input);
		}
		input.addEventListener('click', function (e) { e.stopPropagation(); });
		input.addEventListener('mousedown', function (e) { e.stopPropagation(); });
		input.addEventListener('keydown', function (e) {
			if (!e) return;
			if (e.key === 'Enter') { e.preventDefault(); finish(true); }
			else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
		});
		input.addEventListener('blur', function () { finish(true); });
		if (typeof input.focus === 'function') input.focus();
		if (typeof input.select === 'function') input.select();
	}

	function setupHeaderObserver(header) {
		if (!header || header.__dshHeaderObs || typeof MutationObserver !== 'function') return false;
		try {
			var obs = new MutationObserver(function (mutations) {
				var hasChildList = !Array.isArray(mutations) || mutations.some(function (m) { return m && m.type === 'childList'; });
				if (hasChildList && header.__dshInteractBound) ensureTabAttrs(header);
				if (header.__dshHomeNativeLi) syncHeaderHomeBtn(header.__dshHomeNativeLi);
			});
			obs.observe(header, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
			header.__dshHeaderObs = true;
			return true;
		} catch (error) {
			return false;
		}
	}

	function setupTabInteractions(header) {
		ensureTabAttrs(header);
		if (header.__dshInteractBound) return;
		header.__dshInteractBound = true;

		setupHeaderObserver(header);

		header.addEventListener('dblclick', function (event) {
			if (!event || isCloseIcon(event.target)) return;
			var el = event.target;
			if (el && el.tagName && String(el.tagName).toLowerCase() === 'input') return;
			var li = closestLi(el);
			if (!li) return;
			event.preventDefault();
			event.stopPropagation();
			beginRenameTab(li);
		});

		var dragSrc = null;
		var dropBefore = true;
		var clearMarks = function () {
			var lis = header.querySelectorAll('li');
			for (var i = 0; i < lis.length; i += 1) {
				if (lis[i].style) {
					lis[i].style.boxShadow = '';
					lis[i].style.opacity = '';
				}
			}
		};

		header.addEventListener('dragstart', function (event) {
			if (!event || isCloseIcon(event.target) || (event.target && event.target.tagName === 'INPUT')) {
				if (event && event.preventDefault) event.preventDefault();
				return;
			}
			var li = closestLi(event.target);
			if (!li) return;
			dragSrc = li;
			try {
				if (event.dataTransfer) {
					event.dataTransfer.effectAllowed = 'move';
					event.dataTransfer.setData('text/plain', li.getAttribute('lay-id') || 'tab');
				}
			} catch (error) { /* ignore */ }
			if (li.style) li.style.opacity = '0.5';
		});

		header.addEventListener('dragover', function (event) {
			if (!dragSrc || !event) return;
			var target = closestLi(event.target);
			if (!target || target === dragSrc) return;
			if (event.preventDefault) event.preventDefault();
			var lis = header.querySelectorAll('li');
			for (var i = 0; i < lis.length; i += 1) {
				if (lis[i] !== dragSrc && lis[i].style) lis[i].style.boxShadow = '';
			}
			dropBefore = true;
			if (typeof target.getBoundingClientRect === 'function' && typeof event.clientX === 'number') {
				var rect = target.getBoundingClientRect();
				dropBefore = event.clientX < rect.left + rect.width / 2;
			}
			if (target.style) {
				target.style.boxShadow = dropBefore ? 'inset 3px 0 0 #0a7' : 'inset -3px 0 0 #0a7';
			}
		});

		header.addEventListener('drop', function (event) {
			if (!dragSrc || !event) return;
			var target = closestLi(event.target);
			var src = dragSrc;
			clearMarks();
			dragSrc = null;
			if (!target || target === src || isHomeTabLi(target)) return;
			if (event.preventDefault) event.preventDefault();

			var beforeLis = Array.prototype.slice.call(header.querySelectorAll('li'));
			var oldIdx = beforeLis.indexOf(src);
			if (oldIdx < 0) return;

			var refLi = dropBefore ? target : target.nextSibling;
			if (refLi === src) return;
			header.insertBefore(src, refLi || null);

			var afterLis = Array.prototype.slice.call(header.querySelectorAll('li'));
			var newIdx = afterLis.indexOf(src);
			var appBody = byId(document, 'LAY_app_body');
			var items = bodyItemsOf(appBody);
			if (appBody && items.length === beforeLis.length && newIdx >= 0 && oldIdx !== newIdx) {
				var movingBody = items[oldIdx];
				var remaining = items.filter(function (x) { return x !== movingBody; });
				var refBody = newIdx < remaining.length ? remaining[newIdx] : null;
				moveDomNode(appBody, movingBody, refBody);
			}
		});

		header.addEventListener('dragend', function () {
			clearMarks();
			dragSrc = null;
		});
	}

	/** 去掉「筛选」按钮里多余的三点图标（⋮），并同步 jQuery original-html 缓存。 */
	function stripSearchDots(searchBtn) {
		if (!searchBtn) return;
		var kids = Array.prototype.slice.call(searchBtn.children || []);
		kids.forEach(function (ch) {
			var tag = String(ch && ch.tagName || '').toLowerCase();
			var cls = String(ch && ch.className || '');
			if (tag === 'i' || cls.indexOf('layui-icon') >= 0) {
				try { ch.remove(); } catch (e) { if (ch.parentNode) ch.parentNode.removeChild(ch); }
			}
		});
		searchBtn.textContent = '筛选';
		try {
			var jq = pageWindow() && pageWindow().jQuery;
			if (jq) jq(searchBtn).data('original-html', '筛选');
			else runInPage('try{if(window.jQuery)jQuery("#search_btn_PageList").data("original-html","筛选");}catch(e){}');
		} catch (e) { /* ignore */ }
	}

	/** 统一「筛选」与「新增」按钮为 32px 紧凑高度，与同行输入框上下边缘严格齐平。 */
	function styleUniformToolbarBtn(btn, fallbackText) {
		if (!btn) return;
		if (fallbackText && (!btn.children || !btn.children.length)) {
			btn.textContent = String(btn.textContent || fallbackText).trim() || fallbackText;
		}
		if (!btn.style) return;
		btn.style.display = 'inline-flex';
		btn.style.alignItems = 'center';
		btn.style.justifyContent = 'center';
		btn.style.height = '32px';
		btn.style.lineHeight = '32px';
		btn.style.padding = '0 15px';
		btn.style.margin = '0';
		btn.style.fontSize = '13px';
		btn.style.borderRadius = '4px';
		btn.style.border = '1px solid transparent';
		btn.style.boxSizing = 'border-box';
		btn.style.whiteSpace = 'nowrap';
		btn.style.verticalAlign = 'middle';
	}

	/** 查找工具栏中的「新增」按钮。 */
	function findAddBtn(container) {
		if (!container || typeof container.querySelectorAll !== 'function') return null;
		var candidates = container.querySelectorAll('a, button');
		for (var i = 0; i < candidates.length; i += 1) {
			if (String(candidates[i].textContent || '').trim() === '新增') return candidates[i];
		}
		return candidates.length ? candidates[0] : null;
	}

	/**
	 * 美化邀约列表顶部工具栏（严格双层架构 · 32px 统一高度 · 右侧固定主按钮）：
	 * - 独立列表页与 /Home/Main 内嵌页统一将「筛选」「新增」并排固定在第 1 层右侧（.list-toolbar-right），去掉三点图标；
	 * - 原 #search_btn_PageList 隐藏保留在 #search_form_PageList 内部，确保原生 jQuery 后代选择器回调 100% 有效；
	 * - 隐藏冗余的「日期筛选：」静态文字标签，并为关键词框打上弹性伸缩标记；
	 * - 独立页的「主/多/贴」胶囊统一迁入第 2 层（#dsh-quick-filter-bar）最右端，彻底消除宽屏右侧三排按钮失衡。
	 */
	function beautifyListToolbar(isStandalone) {
		if (!document || !document.body || typeof document.querySelector !== 'function') return false;
		var toolbar = document.querySelector('.list-toolbar');
		var toolbarRight = document.querySelector('.list-toolbar-right');
		var searchForm = byId(document, 'search_form_PageList');
		var searchBtn = byId(document, 'search_btn_PageList');
		if (!searchForm || !searchBtn || !toolbarRight) return false;

		var searchWrap = closestByClass(searchBtn, 'dropdown-menu', searchForm) || searchBtn;

		stripSearchDots(searchBtn);

		// 1. 隐藏冗余的「日期筛选：」静态标签（避免 padding-top:8px 导致基线下沉且白占 72px 宽度）
		var dateLbl = byId(document, 'label_');
		if (dateLbl) {
			var lblWrap = closestByClass(dateLbl, 'layui-input-inline', searchForm);
			if (lblWrap && lblWrap.style) {
				lblWrap.style.display = 'none';
				if (lblWrap.setAttribute) lblWrap.setAttribute('data-dsh-hidden-label', '1');
			}
		}

		// 2. 给可见筛选项容器打上字段标记，配合 CSS 紧凑等比缩宽与关键词框弹性伸缩，让「日期范围」稳居第一行
		var tagFields = ['organize_id', 'number', 'status', 'keywords', 'is_attend', 'interview_result', 'dateRange_type', 'dateRange'];
		for (var ti = 0; ti < tagFields.length; ti += 1) {
			var fWrap = findSearchFieldWrap(searchForm, tagFields[ti]);
			if (fWrap && fWrap.setAttribute) fWrap.setAttribute('data-dsh-field', tagFields[ti]);
		}

		// 3. 保留原 #search_btn_PageList 在 #search_form_PageList 内（仅隐藏），右侧统一挂载代理「筛选」+「新增」
		if (searchWrap.style) searchWrap.style.display = 'none';
		if (searchWrap.setAttribute) searchWrap.setAttribute('data-dsh-hidden-search', '1');

		var btnGroup = typeof toolbarRight.querySelector === 'function' ? toolbarRight.querySelector('.emt-btngroup') : null;
		var addBtn = findAddBtn(btnGroup || toolbarRight);
		if (!addBtn) addBtn = findAddBtn(searchForm);

		var groupHost = btnGroup || toolbarRight;
		if (groupHost.style) {
			groupHost.style.display = 'flex';
			groupHost.style.flexDirection = 'row';
			groupHost.style.alignItems = 'center';
			groupHost.style.justifyContent = 'flex-end';
			groupHost.style.gap = '8px';
			groupHost.style.margin = '0';
			groupHost.style.lineHeight = 'normal';
			groupHost.style.flexWrap = 'nowrap';
		}
		if (addBtn && addBtn.parentNode !== groupHost) groupHost.appendChild(addBtn);

		var proxy = byId(document, 'dsh-wx-search-proxy');
		if (!proxy) {
			proxy = document.createElement('button');
			proxy.id = 'dsh-wx-search-proxy';
			proxy.type = 'button';
			proxy.className = 'layui-btn layui-btn-normal';
			proxy.textContent = '筛选';
			proxy.addEventListener('click', function (event) {
				if (event && event.preventDefault) event.preventDefault();
				if (event && event.stopPropagation) event.stopPropagation();
				if (typeof searchBtn.click === 'function') searchBtn.click();
			});
			var syncProxy = function () {
				var disabled = isBtnDisabled(searchBtn);
				proxy.disabled = disabled;
				var cls = String(proxy.className || '').replace(/\blayui-btn-disabled\b/g, '').trim();
				proxy.className = disabled ? (cls + ' layui-btn-disabled') : cls;
			};
			syncProxy();
			if (typeof MutationObserver === 'function') {
				try {
					var mo = new MutationObserver(syncProxy);
					mo.observe(searchBtn, { attributes: true, attributeFilter: ['class', 'disabled'] });
				} catch (e) { /* ignore */ }
			}
			if (addBtn && addBtn.parentNode === groupHost) groupHost.insertBefore(proxy, addBtn);
			else groupHost.appendChild(proxy);
		}
		styleUniformToolbarBtn(proxy, '筛选');
		styleUniformToolbarBtn(addBtn, '新增');

		if (toolbar && toolbar.style) {
			toolbar.style.alignItems = 'flex-end';
			toolbar.style.gap = '10px';
		}
		if (toolbarRight.style) {
			toolbarRight.style.display = 'flex';
			toolbarRight.style.flexDirection = 'row';
			toolbarRight.style.alignItems = 'center';
			toolbarRight.style.justifyContent = 'flex-end';
			toolbarRight.style.alignSelf = 'flex-end';
			toolbarRight.style.gap = '8px';
			toolbarRight.style.flex = 'none';
		}
		if (toolbar && toolbar.setAttribute) {
			toolbar.setAttribute('data-dsh-toolbar-mode', isStandalone ? 'standalone' : 'embedded');
		}
		return true;
	}

	var STANDALONE_BAR_CSS = 'display:inline-flex;align-items:center;gap:6px;flex-wrap:nowrap;margin:0;';

	/** 单独打开列表页（没有外层页签条）时，仅保留「仪表盘」胶囊（多选合并进标蓝行，粘贴可用 Alt+Shift+V）。 */
	function mountStandalonePill() {
		if (!isTopFrame() || tabStrip()) return;
		var path = currentPath();
		if (path.indexOf('Yaoyue/List') < 0) return;
		if (!document.body || byId(document, 'dsh-wx-standalone-bar')) return;

		var toolbarRight = document.querySelector ? document.querySelector('.list-toolbar-right') : null;
		var bar = document.createElement('nav');
		bar.id = 'dsh-wx-standalone-bar';

		var mkPill = function (id, text, title, color, borderColor, onClick) {
			var b = document.createElement('button');
			b.id = id;
			b.type = 'button';
			b.textContent = text;
			b.title = title;
			b.style.cssText = 'height:24px;padding:0 10px;border-radius:999px;border:1px solid ' + borderColor + ';background:#fff;'
				+ 'color:' + color + ';font-size:12px;font-weight:600;line-height:22px;box-sizing:border-box;display:inline-flex;align-items:center;'
				+ 'cursor:pointer;white-space:nowrap;';
			b.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); onClick(); });
			return b;
		};

		bar.appendChild(mkPill('dsh-wx-home-pill', '仪表盘', '打开主页数据仪表盘', '#1677ff', 'rgba(22,119,255,.45)', openHomeModal));

		var qfBar = byId(document, 'dsh-quick-filter-bar');
		var qfRight = qfBar && qfBar.querySelector ? qfBar.querySelector('.dsh-qf-right') : null;
		if (qfRight) {
			bar.style.cssText = STANDALONE_BAR_CSS;
			var sep = document.createElement('span');
			sep.className = 'dsh-qf-sep';
			qfRight.appendChild(sep);
			qfRight.appendChild(bar);
		} else if (toolbarRight && typeof toolbarRight.appendChild === 'function') {
			bar.style.cssText = STANDALONE_BAR_CSS;
			toolbarRight.appendChild(bar);
			beautifyListToolbar(true);
		} else {
			bar.style.cssText = 'position:fixed;top:6px;right:12px;z-index:99990;display:flex;align-items:center;gap:6px;opacity:.68;transition:opacity .15s;';
			bar.addEventListener('mouseenter', function () { bar.style.opacity = '1'; });
			bar.addEventListener('mouseleave', function () { bar.style.opacity = '.68'; });
			document.body.appendChild(bar);
		}
	}

	/* ==================================================================
	 * 05 list —— 对外提供：beautifyListToolbar · mountStandalonePill · setupListEnhancements
	 *   - A3：折叠隐藏低频筛选项（面试官、性别、面试岗位、招聘渠道），按钮「展开/收起过滤条件」含非空防藏保护
	 *   - B1+B2：快捷筛选胶囊（今日待面 / 今日已面 / 本月入职 / 重置）
	 *   - B3：搜索框回车直筛（含 IME 保护与 page.* 同步）
	 *   - #4：表格 14 列精简展示与严格排序（固定右侧操作列保持不动）
	 *   - #5：动态贴底计算表格高度，消除 Win10 Firefox 等环境分页条下方大片空白
	 *   - C4：序号按「月序号 / 仅序号 / 报序号」模式轻点复制；微信/BOSS/姓名轻点即复制
	 * ================================================================== */

	var LIST_FILTER_FOLD_KEY = 'wx-invite-helper-list-filter-folded';
	var LIST_FOLD_FIELDS = ['interviewer', 'gender', 'post', 'zp_channel'];
	var LIST_NUM_COPY_MODE_KEY = 'wx-invite-helper-num-copy-mode';
	var LIST_COL_MODE_KEY = 'wx-invite-helper-list-col-mode';
	var LIST_COPY_FIELDS = { number_code: true, wechat_username: true, wechat_user_id: true, boss_username: true, real_name: true };
	var listTableObserver = null;
	var listTableRefitTimer = null;
	var listTableReordering = false;

	function isSplitListEmbed() {
		try {
			if (window.location && String(window.location.search || '').indexOf('dsh_split=1') >= 0) return true;
			if (window.frameElement && window.frameElement.id === 'dsh-home-split-iframe') return true;
		} catch (e) { /* ignore */ }
		return false;
	}

	function ensureListEnhanceStyles() {
		ensureStyle('dsh-list-enhance-styles', ''
			+ '.layui-elem-quote{padding:8px 10px!important;margin-top:6px!important;margin-bottom:6px!important}'
			+ '#search_form_PageList{display:flex!important;flex-wrap:wrap!important;align-items:center!important;gap:6px!important;margin:0!important}'
			+ '#search_form_PageList .layui-input-inline{margin:0!important;display:inline-flex;align-items:center}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field] .layui-input,#search_form_PageList .layui-input-inline[data-dsh-field] .layui-form-select{width:100%!important;box-sizing:border-box!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="organize_id"]{width:108px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="number"]{width:84px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="status"]{width:102px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="keywords"]{flex:1 1 150px!important;min-width:140px!important;max-width:240px!important;width:auto!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="keywords"] .input-group,#search_form_PageList #keywords{width:100%!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="is_attend"]{width:96px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="interview_result"]{width:108px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="dateRange_type"]{width:116px!important}'
			+ '#search_form_PageList .layui-input-inline[data-dsh-field="dateRange"]{width:130px!important}'
			+ '#search_form_PageList .layui-input,#search_form_PageList .layui-select-title input{height:32px!important;line-height:32px!important;font-size:13px!important;border-radius:4px!important}'
			+ '#search_form_PageList .layui-form-select dl{top:35px!important}'
			+ '#dsh-quick-filter-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;margin-top:6px;padding-top:6px;border-top:1px solid #eef2f6;font-size:12px}'
			+ '#dsh-quick-filter-bar .dsh-qf-left,#dsh-quick-filter-bar .dsh-qf-right{display:flex;flex-wrap:wrap;align-items:center;gap:6px}'
			+ '#dsh-quick-filter-bar .dsh-qf-label{color:#64748b;font-weight:600;margin-right:2px;line-height:24px}'
			+ '#dsh-quick-filter-bar .dsh-qf-sep{width:1px;height:14px;background:#cbd5e1;margin:0 2px;flex:none;display:inline-block}'
			+ '#dsh-quick-filter-bar .dsh-qf-btn{height:24px;padding:0 10px;border-radius:999px;border:1px solid #cbd5e1;background:#fff;color:#334155;font-size:12px;line-height:22px;box-sizing:border-box;display:inline-flex;align-items:center;cursor:pointer;transition:all .15s;white-space:nowrap}'
			+ '#dsh-quick-filter-bar .dsh-qf-btn:hover{border-color:#1677ff;color:#1677ff;background:#eff6ff}'
			+ '#dsh-quick-filter-bar .dsh-qf-btn.is-active{background:#1677ff;border-color:#1677ff;color:#fff;font-weight:600}'
			+ '#dsh-quick-filter-bar .dsh-qf-btn.is-reset{color:#64748b;border-color:#e2e8f0}'
			+ '#dsh-quick-filter-bar .dsh-qf-btn.is-reset:hover{color:#dc2626;border-color:#fca5a5;background:#fef2f2}'
			+ '#dsh-quick-filter-bar .dsh-seg-group{height:24px;box-sizing:border-box;display:inline-flex;align-items:center;border:1px solid #cbd5e1;border-radius:999px;background:#fff;overflow:hidden}'
			+ '#dsh-quick-filter-bar .dsh-seg-btn{height:22px;padding:0 9px;border:0;border-right:1px solid #e2e8f0;background:transparent;color:#334155;font-size:12px;line-height:22px;display:inline-flex;align-items:center;cursor:pointer;transition:all .15s;white-space:nowrap}'
			+ '#dsh-quick-filter-bar .dsh-seg-btn:last-child{border-right:0}'
			+ '#dsh-quick-filter-bar .dsh-seg-btn:hover{color:#1677ff;background:#eff6ff}'
			+ '#dsh-quick-filter-bar .dsh-seg-btn.is-active{background:#1677ff;color:#fff;font-weight:600}'
			+ '.layui-table-view[data-dsh-fitted="1"]{margin-bottom:0!important}'
			+ Object.keys(LIST_COPY_FIELDS).map(function (f) { return '.layui-table-main td[data-field="' + f + '"]'; }).join(',') + '{cursor:copy}'
			+ '#dsh-copy-pop{position:fixed;z-index:99999;pointer-events:none;padding:3px 9px;border-radius:999px;background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;font-size:11px;font-weight:600;box-shadow:0 3px 10px rgba(0,0,0,.12);white-space:nowrap}'
			+ 'html[data-dsh-split-list="1"] .list-toolbar,html[data-dsh-split-list="1"] .list-toolbar-right,html[data-dsh-split-list="1"] #search_form_PageList{display:none!important}'
			+ 'html[data-dsh-split-list="1"] #dsh-quick-filter-bar{margin-top:0!important;padding-top:0!important;border-top:0!important}'
			+ 'html[data-dsh-split-list="1"] #dsh-filter-fold-btn,html[data-dsh-split-list="1"] #dsh-col-mode-btn,html[data-dsh-split-list="1"] #dsh-quick-filter-bar .dsh-qf-sep{display:none!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="green"],.layui-table-view tr[data-dsh-row-tone="green"] td{background-color:#ecfdf5!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="green"]:hover,.layui-table-view tr[data-dsh-row-tone="green"].layui-table-hover,.layui-table-view tr[data-dsh-row-tone="green"]:hover td,.layui-table-view tr[data-dsh-row-tone="green"].layui-table-hover td{background-color:#d1fae5!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="green"] td[data-field="status_text"] .layui-table-cell,.layui-table-view tr[data-dsh-row-tone="green"] td[data-field="status"] .layui-table-cell{color:#047857!important;font-weight:600}'
			+ '.layui-table-view tr[data-dsh-row-tone="blue"],.layui-table-view tr[data-dsh-row-tone="blue"] td{background-color:#eff6ff!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="blue"]:hover,.layui-table-view tr[data-dsh-row-tone="blue"].layui-table-hover,.layui-table-view tr[data-dsh-row-tone="blue"]:hover td,.layui-table-view tr[data-dsh-row-tone="blue"].layui-table-hover td{background-color:#dbeafe!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="blue"] td[data-field="status_text"] .layui-table-cell,.layui-table-view tr[data-dsh-row-tone="blue"] td[data-field="status"] .layui-table-cell{color:#1d4ed8!important;font-weight:600}'
			+ '.layui-table-view tr[data-dsh-row-tone="yellow"],.layui-table-view tr[data-dsh-row-tone="yellow"] td{background-color:#fefce8!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="yellow"]:hover,.layui-table-view tr[data-dsh-row-tone="yellow"].layui-table-hover,.layui-table-view tr[data-dsh-row-tone="yellow"]:hover td,.layui-table-view tr[data-dsh-row-tone="yellow"].layui-table-hover td{background-color:#fef3c7!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="yellow"] td[data-field="status_text"] .layui-table-cell,.layui-table-view tr[data-dsh-row-tone="yellow"] td[data-field="status"] .layui-table-cell{color:#b45309!important;font-weight:600}'
			+ '.layui-table-view tr[data-dsh-row-tone="red"],.layui-table-view tr[data-dsh-row-tone="red"] td{background-color:#fef2f2!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="red"]:hover,.layui-table-view tr[data-dsh-row-tone="red"].layui-table-hover,.layui-table-view tr[data-dsh-row-tone="red"]:hover td,.layui-table-view tr[data-dsh-row-tone="red"].layui-table-hover td{background-color:#fee2e2!important}'
			+ '.layui-table-view tr[data-dsh-row-tone="red"] td[data-field="status_text"] .layui-table-cell,.layui-table-view tr[data-dsh-row-tone="red"] td[data-field="status"] .layui-table-cell{color:#dc2626!important;font-weight:600}');
	}

	function readListNumCopyMode() {
		var v = lsGet(LIST_NUM_COPY_MODE_KEY, '');
		if (v === 'only' || v === 'report' || v === 'month') return v;
		return 'month';
	}

	function syncNumCopyModeUi() {
		var cur = readListNumCopyMode();
		var modes = ['month', 'only', 'report'];
		for (var i = 0; i < modes.length; i += 1) {
			var btn = byId(document, 'dsh-num-mode-' + modes[i]);
			if (btn) setClassFlag(btn, 'is-active', cur === modes[i]);
		}
	}

	function readListFilterFolded() {
		return lsGet(LIST_FILTER_FOLD_KEY, null) !== '0';
	}

	function readListColMode() {
		return lsGet(LIST_COL_MODE_KEY, '') === 'all' ? 'all' : 'compact';
	}

	function findFormControlsByName(form, fieldName) {
		var out = [];
		if (!form || !form.querySelectorAll) return out;
		var all = form.querySelectorAll('select, input, textarea');
		for (var i = 0; i < all.length; i += 1) {
			var el = all[i];
			var n = String((el.getAttribute && el.getAttribute('name')) || el.name || '');
			if (n === fieldName) out.push(el);
		}
		return out;
	}

	function findVisibleFormControl(form, fieldName) {
		var list = findFormControlsByName(form, fieldName);
		for (var i = 0; i < list.length; i += 1) {
			var t = String((list[i].getAttribute && list[i].getAttribute('type')) || list[i].type || '').toLowerCase();
			if (t !== 'hidden') return list[i];
		}
		return list.length ? list[0] : null;
	}

	function findSearchFieldWrap(form, fieldName) {
		var el = findVisibleFormControl(form, fieldName);
		if (!el) return null;
		return closestByClass(el, 'layui-input-inline', form) || el.parentElement || el.parentNode || el;
	}

	function applyListFilterFold() {
		var form = byId(document, 'search_form_PageList');
		if (!form) return;
		var folded = readListFilterFolded();
		var activeCount = 0;
		for (var i = 0; i < LIST_FOLD_FIELDS.length; i += 1) {
			var fname = LIST_FOLD_FIELDS[i];
			var wrap = findSearchFieldWrap(form, fname);
			if (!wrap || !wrap.style) continue;
			var ctrl = findVisibleFormControl(form, fname);
			var hasVal = Boolean(ctrl && String(ctrl.value || '').trim());
			if (hasVal) activeCount += 1;
			// 非空防藏保护：被折叠项若当前有值，保持可见以免“隐形筛选”误导
			wrap.style.display = (folded && !hasVal) ? 'none' : '';
			if (wrap.setAttribute) wrap.setAttribute('data-dsh-fold-field', fname);
		}
		var foldBtn = byId(document, 'dsh-filter-fold-btn');
		if (foldBtn) {
			if (folded) {
				foldBtn.textContent = activeCount > 0 ? ('展开过滤条件(已选' + activeCount + ') ▾') : '展开过滤条件 ▾';
			} else {
				foldBtn.textContent = '收起过滤条件 ▴';
			}
		}
		fitListTableHeight();
	}

	function resolveSelectOptionValue(form, fieldName, label, fallback) {
		var sel = findVisibleFormControl(form, fieldName);
		if (sel && sel.options) {
			for (var i = 0; i < sel.options.length; i += 1) {
				if (String(sel.options[i].text || sel.options[i].textContent || '').trim() === label) {
					return String(sel.options[i].value || '');
				}
			}
		}
		return fallback;
	}

	var applyingCardFilter = false;
	var activeDashboardCardKey = '';

	function setListCardExtraSql(extraSql, forceDefaultSortOnce) {
		var sqlStr = String(extraSql == null ? '' : extraSql).trim();
		runInPage('(function(sql,forceSort){try{'
			+ 'window.__dshListOrderHook=true;'
			+ 'window.__dshCardExtraSql=sql;'
			+ 'if(forceSort){window.__dshForceDefaultSortOnce=true;}'
			+ '}catch(e){}})(' + JSON.stringify(sqlStr) + ',' + (forceDefaultSortOnce ? 'true' : 'false') + ');');
	}

	function notifyParentCardFilterCleared() {
		if (!isSplitListEmbed()) return;
		try {
			if (window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
				window.parent.postMessage({ type: 'dsh-split-list-card-cleared' }, window.location.origin);
			}
		} catch (e) { /* ignore */ }
	}

	function clearCardFilterState(notifyParent, forceDefaultSortOnce) {
		var hadCard = Boolean(activeDashboardCardKey);
		activeDashboardCardKey = '';
		setListCardExtraSql('', Boolean(forceDefaultSortOnce));
		if (notifyParent && hadCard) notifyParentCardFilterCleared();
	}

	function applyDashboardCardFilter(spec) {
		if (!spec || !spec.fields) return false;
		var form = byId(document, 'search_form_PageList');
		if (!form) return false;
		activeDashboardCardKey = String(spec.cardKey || '');
		setListCardExtraSql(spec.extraSql || '', true);
		applyingCardFilter = true;
		try {
			applyListFilterValues(spec.fields, '');
		} finally {
			window.setTimeout(function () { applyingCardFilter = false; }, 0);
		}
		return true;
	}

	function bindDashboardCardMessageBridge() {
		if (window.__dshCardMsgBridgeBound) return;
		window.__dshCardMsgBridgeBound = true;
		var searchBtn = byId(document, 'search_btn_PageList');
		if (searchBtn && !searchBtn.__dshCardClearBound) {
			searchBtn.__dshCardClearBound = true;
			searchBtn.addEventListener('click', function () {
				if (applyingCardFilter) return;
				clearCardFilterState(true, false);
			}, true);
		}
		if (!isSplitListEmbed()) return;
		window.addEventListener('message', function (ev) {
			if (!ev || ev.origin !== window.location.origin) return;
			var data = ev.data;
			if (!data || typeof data !== 'object') return;
			if (data.type === 'dsh-dash-card-filter') {
				applyDashboardCardFilter(data);
			}
		});
		try {
			if (window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
				window.parent.postMessage({ type: 'dsh-split-list-ready' }, window.location.origin);
			}
		} catch (e) { /* ignore */ }
	}

	function ensureDefaultSortInitialReload() {
		if (window.__dshDefaultSortInitChecked) return;
		window.__dshDefaultSortInitChecked = true;
		window.setTimeout(function () {
			if (activeDashboardCardKey) return;
			runInPage('(function(){try{'
				+ 'window.__dshListOrderHook=true;'
				+ 'if(window.__dshListDefaultSortSeen)return;'
				+ 'var btn=document.getElementById("search_btn_PageList");'
				+ 'if(btn&&typeof btn.click==="function"&&!btn.disabled){btn.click();}'
				+ '}catch(e){}})();');
		}, 350);
	}

	function applyListFilterValues(fields, activeBtnId) {
		var form = byId(document, 'search_form_PageList');
		var searchBtn = byId(document, 'search_btn_PageList');
		if (!form) return;

		// 1. 先同步当前文档 DOM（保证独立环境与沙箱测试立即可见）
		Object.keys(fields).forEach(function (k) {
			var v = String(fields[k] == null ? '' : fields[k]);
			var nodes = findFormControlsByName(form, k);
			for (var i = 0; i < nodes.length; i += 1) {
				try { nodes[i].value = v; } catch (e) { /* ignore */ }
			}
		});

		// 高亮当前选中的快捷胶囊
		var bar = byId(document, 'dsh-quick-filter-bar');
		if (bar && bar.querySelectorAll) {
			var qBtns = bar.querySelectorAll('.dsh-qf-preset');
			for (var j = 0; j < qBtns.length; j += 1) {
				setClassFlag(qBtns[j], 'is-active', Boolean(activeBtnId && qBtns[j].id === activeBtnId));
			}
		}
		applyListFilterFold();

		// 2. 通过 runInPage 在页面原生上下文同步 window.page.<field> + layui.form.render，再统一由外层点一次筛选避免沙箱双触发
		var payload = JSON.stringify(fields);
		runInPage('(function(map){try{'
			+ 'var $=window.jQuery||window.$;'
			+ 'Object.keys(map).forEach(function(k){'
			+ 'var v=map[k];'
			+ 'if($){$("#search_form_PageList [name=\\""+k+"\\"]").val(v);}'
			+ PAGE_SET_SNIPPET
			+ '});'
			+ 'if(window.layui&&window.layui.form){window.layui.form.render("select");}'
			+ '}catch(e){console.error("[邀约助手] 快捷筛选同步失败：",e);}})(' + payload + ');');
		if (searchBtn && typeof searchBtn.click === 'function' && !isBtnDisabled(searchBtn)) {
			searchBtn.click();
		}
	}

	function clearListRowHighlights() {
		var view = findListTableView() || document;
		var cleared = false;
		if (view && view.querySelectorAll) {
			var allRows = view.querySelectorAll('tr');
			for (var i = 0; i < allRows.length; i += 1) {
				if (String(allRows[i].className || '').indexOf('list-row-selected') >= 0) {
					setClassFlag(allRows[i], 'list-row-selected', false);
					cleared = true;
				}
			}
		}
		if (cleared) {
			runInPage('try{if(typeof listUpdatePageExtra==="function")listUpdatePageExtra();}catch(e){}');
		}
		return cleared;
	}

	function mountQuickFilterBar() {
		if (byId(document, 'dsh-quick-filter-bar')) return;
		var form = byId(document, 'search_form_PageList');
		var toolbar = document.querySelector ? document.querySelector('.list-toolbar') : null;
		if (!form || !toolbar || !toolbar.parentNode) return;

		var bar = document.createElement('div');
		bar.id = 'dsh-quick-filter-bar';
		var left = document.createElement('div');
		left.className = 'dsh-qf-left';
		var right = document.createElement('div');
		right.className = 'dsh-qf-right';

		var lbl = document.createElement('span');
		lbl.className = 'dsh-qf-label';
		lbl.textContent = '快捷筛选：';
		left.appendChild(lbl);

		var mkPreset = function (id, text, presetKey, extraCls) {
			var b = document.createElement('button');
			b.id = id;
			b.type = 'button';
			b.className = 'dsh-qf-btn dsh-qf-preset' + (extraCls ? (' ' + extraCls) : '');
			b.textContent = text;
			b.addEventListener('click', function (e) {
				if (e && e.preventDefault) e.preventDefault();
				if (e && e.stopPropagation) e.stopPropagation();
				if (presetKey === 'reset' && clearListRowHighlights()) return;
				clearCardFilterState(true, true);
				var fields = buildQuickFilterPreset(presetKey, new Date(), {
					rangeSep: ' ~ ',
					waitingStatus: resolveSelectOptionValue(form, 'status', '等待面试', '0'),
					attendYes: resolveSelectOptionValue(form, 'is_attend', '是', '1'),
					attendNo: resolveSelectOptionValue(form, 'is_attend', '否', '0'),
					trainedStatus: resolveSelectOptionValue(form, 'status', '已培训', '4'),
					trainingDateType: resolveSelectOptionValue(form, 'dateRange_type', '培训日期', '培训日期'),
				});
				applyListFilterValues(fields, presetKey === 'reset' ? '' : id);
			});
			return b;
		};

		left.appendChild(mkPreset('dsh-qf-candidates', '候选人', 'candidates', ''));
		left.appendChild(mkPreset('dsh-qf-today-waiting', '今日待面', 'today_waiting', ''));
		left.appendChild(mkPreset('dsh-qf-today-interviewed', '今日已面', 'today_interviewed', ''));
		left.appendChild(mkPreset('dsh-qf-today-added', '今日入库', 'today_added', ''));
		left.appendChild(mkPreset('dsh-qf-month-joined', '本月入职', 'month_joined', ''));
		left.appendChild(mkPreset('dsh-qf-reset', '重置', 'reset', 'is-reset'));

		var addSep = function () {
			var s = document.createElement('span');
			s.className = 'dsh-qf-sep';
			right.appendChild(s);
		};

		var foldBtn = document.createElement('button');
		foldBtn.id = 'dsh-filter-fold-btn';
		foldBtn.type = 'button';
		foldBtn.className = 'dsh-qf-btn';
		foldBtn.title = '展开或收起「面试官」「性别」「面试岗位」「招聘渠道」四个低频筛选项';
		foldBtn.addEventListener('click', function (e) {
			if (e && e.preventDefault) e.preventDefault();
			var next = !readListFilterFolded();
			lsSet(LIST_FILTER_FOLD_KEY, next ? '1' : '0');
			applyListFilterFold();
		});
		right.appendChild(foldBtn);
		addSep();

		var segGroup = document.createElement('div');
		segGroup.id = 'dsh-num-copy-group';
		segGroup.className = 'dsh-seg-group';
		var mkNumMode = function (mode, label, tip) {
			var b = document.createElement('button');
			b.id = 'dsh-num-mode-' + mode;
			b.type = 'button';
			b.className = 'dsh-seg-btn';
			b.textContent = label;
			b.title = tip;
			b.addEventListener('click', function (e) {
				if (e && e.preventDefault) e.preventDefault();
				if (e && e.stopPropagation) e.stopPropagation();
				lsSet(LIST_NUM_COPY_MODE_KEY, mode);
				syncNumCopyModeUi();
			});
			return b;
		};
		segGroup.appendChild(mkNumMode('month', '月序号', '点击序号复制时包含 yymm- 前缀（如 2611-12）'));
		segGroup.appendChild(mkNumMode('only', '仅序号', '点击序号复制时去掉 yymm- 前缀（仅复制编号数字）'));
		segGroup.appendChild(mkNumMode('report', '报序号', '点击序号复制 姓名+月序号（姓名取 真实姓名 > 微信名 > BOSS名称，如 张三2611-12）'));
		right.appendChild(segGroup);
		addSep();

		var colBtn = document.createElement('button');
		colBtn.id = 'dsh-col-mode-btn';
		colBtn.type = 'button';
		colBtn.className = 'dsh-qf-btn';
		colBtn.title = '在精简 14 列（已重排顺序）与系统全部列之间切换';
		colBtn.addEventListener('click', function (e) {
			if (e && e.preventDefault) e.preventDefault();
			var next = readListColMode() === 'compact' ? 'all' : 'compact';
			lsSet(LIST_COL_MODE_KEY, next);
			applyListTableColumns();
			fitListTableHeight();
		});
		right.appendChild(colBtn);

		// 独立列表页：若已创建「主 / 多 / 贴」胶囊条，直接迁入第 2 层最右端（消灭原右侧三排按钮高塔）
		if (isSplitListEmbed()) {
			try {
				if (document.documentElement && document.documentElement.setAttribute) {
					document.documentElement.setAttribute('data-dsh-split-list', '1');
				}
			} catch (err) { /* ignore */ }
			if (toolbar.style) toolbar.style.display = 'none';
			var toolbarRightEl = document.querySelector ? document.querySelector('.list-toolbar-right') : null;
			if (toolbarRightEl && toolbarRightEl.style) toolbarRightEl.style.display = 'none';
			if (form.style) form.style.display = 'none';
			foldBtn.style.display = 'none';
			colBtn.style.display = 'none';
			var seps = right.querySelectorAll ? right.querySelectorAll('.dsh-qf-sep') : [];
			for (var si = 0; si < seps.length; si += 1) {
				if (seps[si] && seps[si].style) seps[si].style.display = 'none';
			}
			bar.style.marginTop = '0';
			bar.style.paddingTop = '0';
			bar.style.borderTop = '0';
		}
		var standaloneBar = byId(document, 'dsh-wx-standalone-bar');
		if (standaloneBar && standaloneBar.parentNode !== right) {
			addSep();
			standaloneBar.style.cssText = STANDALONE_BAR_CSS;
			right.appendChild(standaloneBar);
		}

		bar.appendChild(left);
		bar.appendChild(right);
		toolbar.parentNode.insertBefore(bar, toolbar.nextSibling || null);
	}

	function findListAddButton() {
		if (!document || typeof document.querySelector !== 'function') return null;
		var containers = [
			document.querySelector('.list-toolbar-right'),
			document.querySelector('.list-toolbar'),
		];
		for (var c = 0; c < containers.length; c += 1) {
			var box = containers[c];
			if (!box || typeof box.querySelectorAll !== 'function') continue;
			var nodes = box.querySelectorAll('a, button');
			for (var i = 0; i < nodes.length; i += 1) {
				if (String(nodes[i].textContent || '').trim() === '新增') return nodes[i];
			}
		}
		return null;
	}

	function triggerListShortcutAction(action) {
		if (!byId(document, 'search_form_PageList')) return false;
		if (document.querySelector && document.querySelector('.layui-layer')) return false;
		if (action === 'search') {
			if (document.querySelector && document.querySelector('.layui-laydate')) return false;
			var searchBtn = byId(document, 'search_btn_PageList');
			if (!searchBtn || isBtnDisabled(searchBtn)) return false;
			if (typeof searchBtn.click === 'function') searchBtn.click();
			return true;
		}
		if (action === 'add') {
			var addBtn = findListAddButton();
			if (!addBtn || isBtnDisabled(addBtn)) return false;
			if (typeof addBtn.click === 'function') addBtn.click();
			return true;
		}
		return false;
	}

	function bindSearchEnter() {
		var form = byId(document, 'search_form_PageList');
		if (!form || form.__dshEnterBound) return;
		form.__dshEnterBound = true;
		form.addEventListener('keydown', function (event) {
			if (!event) return;
			var isEnter = event.key === 'Enter' || event.keyCode === 13;
			if (!isEnter || event.isComposing || event.keyCode === 229) return;
			var target = event.target;
			var tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
			if (tag !== 'input') return;
			if (document.querySelector && document.querySelector('.layui-laydate')) return;
			var searchBtn = byId(document, 'search_btn_PageList');
			if (!searchBtn || isBtnDisabled(searchBtn)) return;
			if (event.preventDefault) event.preventDefault();
			if (event.stopPropagation) event.stopPropagation();
			var name = String(target.getAttribute ? (target.getAttribute('name') || '') : (target.name || '')).trim();
			var val = String(target.value == null ? '' : target.value);
			if (name) {
				runInPage('(function(k,v){try{' + PAGE_SET_SNIPPET + '}catch(e){}})('
					+ JSON.stringify(name) + ',' + JSON.stringify(val) + ');');
			}
			if (typeof searchBtn.click === 'function') searchBtn.click();
		});
	}

	function findListTableView() {
		if (!document || !document.querySelector) return null;
		return document.querySelector('.layui-table-view[lay-id="data_list_PageList"]')
			|| document.querySelector('.layui-table-view');
	}

	function reorderTableCellsRow(row, orderList, actionFields, compact) {
		if (!row || !row.children || !row.children.length) return;
		var cells = Array.prototype.slice.call(row.children);
		var byField = {};
		var origList = [];
		for (var i = 0; i < cells.length; i += 1) {
			var c = cells[i];
			var orig = c.getAttribute ? c.getAttribute('data-dsh-orig-idx') : null;
			if (orig == null || orig === '') {
				if (c.setAttribute) c.setAttribute('data-dsh-orig-idx', String(i));
				orig = String(i);
			}
			var f = String(c.getAttribute ? (c.getAttribute('data-field') || '') : '').trim();
			if (f && !byField[f]) byField[f] = c;
			origList.push({ idx: Number(orig), el: c, field: f });
		}

		var desired = [];
		if (compact) {
			var placed = [];
			for (var k = 0; k < orderList.length; k += 1) {
				var target = byField[orderList[k]];
				if (target) {
					setClassFlag(target, 'layui-hide', false);
					desired.push(target);
					placed.push(target);
				}
			}
			// 保留操作占位列在可见列末尾，保证右侧固定操作列对齐
			for (var a = 0; a < origList.length; a += 1) {
				var ac = origList[a];
				if (actionFields[ac.field] && placed.indexOf(ac.el) < 0) {
					setClassFlag(ac.el, 'layui-hide', false);
					desired.push(ac.el);
					placed.push(ac.el);
				}
			}
			// 其余列统一加 layui-hide 隐藏并排在末尾
			for (var r = 0; r < origList.length; r += 1) {
				var rc = origList[r];
				if (placed.indexOf(rc.el) < 0) {
					setClassFlag(rc.el, 'layui-hide', true);
					desired.push(rc.el);
				}
			}
		} else {
			origList.sort(function (x, y) { return x.idx - y.idx; });
			for (var u = 0; u < origList.length; u += 1) {
				setClassFlag(origList[u].el, 'layui-hide', false);
				desired.push(origList[u].el);
			}
		}

		var needMove = desired.length !== cells.length;
		if (!needMove) {
			for (var m = 0; m < desired.length; m += 1) {
				if (desired[m] !== cells[m]) { needMove = true; break; }
			}
		}
		if (needMove) {
			for (var p = 0; p < desired.length; p += 1) row.appendChild(desired[p]);
		}
	}

	function applyRowToneAttr(tr, tone) {
		if (!tr || !tr.getAttribute) return;
		var cur = String(tr.getAttribute('data-dsh-row-tone') || '');
		if (tone) {
			if (cur !== tone && tr.setAttribute) tr.setAttribute('data-dsh-row-tone', tone);
		} else if (cur && tr.removeAttribute) {
			tr.removeAttribute('data-dsh-row-tone');
		}
	}

	/** 按状态列为邀约列表整行（含左右固定列）同步浅色底色与状态加粗。 */
	function applyListRowTones(view) {
		if (!view || !view.querySelector) return;
		var mainBox = view.querySelector('.layui-table-main');
		if (!mainBox || !mainBox.querySelectorAll) return;
		var mainRows = mainBox.querySelectorAll('tbody tr');
		if (!mainRows.length) mainRows = mainBox.querySelectorAll('tr');
		var toneByIdx = {};
		for (var i = 0; i < mainRows.length; i += 1) {
			var tr = mainRows[i];
			var stTd = tr.querySelector ? (tr.querySelector('td[data-field="status_text"]') || tr.querySelector('td[data-field="status"]')) : null;
			var tone = listRowToneOfStatus(stTd ? stTd.textContent : '');
			applyRowToneAttr(tr, tone);
			var idx = tr.getAttribute ? tr.getAttribute('data-index') : null;
			if (idx != null && idx !== '') toneByIdx[String(idx)] = tone;
		}
		var fixedBoxes = view.querySelectorAll ? view.querySelectorAll('.layui-table-fixed') : [];
		for (var fi = 0; fi < fixedBoxes.length; fi += 1) {
			var fRows = fixedBoxes[fi].querySelectorAll ? fixedBoxes[fi].querySelectorAll('.layui-table-body tr') : [];
			for (var fr = 0; fr < fRows.length; fr += 1) {
				var ftr = fRows[fr];
				var fIdx = ftr.getAttribute ? ftr.getAttribute('data-index') : null;
				if (fIdx != null && Object.prototype.hasOwnProperty.call(toneByIdx, String(fIdx))) {
					applyRowToneAttr(ftr, toneByIdx[String(fIdx)]);
				}
			}
		}
	}

	function applyListTableColumns() {
		var mode = readListColMode();
		var compact = mode === 'compact';
		var colBtn = byId(document, 'dsh-col-mode-btn');
		if (colBtn) {
			colBtn.textContent = compact ? '精简 14 列' : '全部列';
			setClassFlag(colBtn, 'is-active', compact);
		}
		var view = findListTableView();
		if (!view || listTableReordering) return;
		var headerBox = view.querySelector ? view.querySelector('.layui-table-header') : null;
		var headerRow = headerBox && headerBox.querySelector ? headerBox.querySelector('tr') : null;
		if (!headerRow || !headerRow.children || !headerRow.children.length) return;

		var actionFields = {};
		var ths = Array.prototype.slice.call(headerRow.children);
		for (var i = 0; i < ths.length; i += 1) {
			var th = ths[i];
			var f = String(th.getAttribute ? (th.getAttribute('data-field') || '') : '').trim();
			var txt = String(th.textContent || '').replace(/\s+/g, '');
			var isSpecial = String(th.className || '').indexOf('layui-table-col-special') >= 0;
			var hasCtrl = Boolean(th.querySelector && th.querySelector('input, button, a'));
			if (txt === '操作' || (isSpecial && (txt !== '' || hasCtrl))) actionFields[f] = true;
		}
		var orderList = listTableColumnOrder();
		var orderSet = {};
		for (var oi = 0; oi < orderList.length; oi += 1) orderSet[orderList[oi]] = true;
		var hasAnyTargetCol = false;
		for (var hi = 0; hi < ths.length; hi += 1) {
			var hf = String(ths[hi].getAttribute ? (ths[hi].getAttribute('data-field') || '') : '').trim();
			if (orderSet[hf]) { hasAnyTargetCol = true; break; }
		}
		if (!hasAnyTargetCol) return;
		listTableReordering = true;
		try {
			reorderTableCellsRow(headerRow, orderList, actionFields, compact);
			var mainBox = view.querySelector ? view.querySelector('.layui-table-main') : null;
			var mainBodyEl = mainBox && mainBox.querySelector ? (mainBox.querySelector('tbody') || mainBox) : null;
			var mainRows = mainBodyEl && mainBodyEl.querySelectorAll ? mainBodyEl.querySelectorAll('tr') : [];
			for (var r = 0; r < mainRows.length; r += 1) {
				reorderTableCellsRow(mainRows[r], orderList, actionFields, compact);
			}
			applyListRowTones(view);
			if (view.setAttribute) view.setAttribute('data-dsh-col-mode', mode);
		} finally {
			listTableReordering = false;
		}
	}

	/** 消除分页栏下方空白：按视口剩余高度精确贴底重算表格容器与表体高度（适配 Win10 Firefox 滚动条）。 */
	function fitListTableHeight() {
		var view = findListTableView();
		if (!view || !view.style) return false;
		var vh = Number(window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0);
		if (!vh || vh < 260) return false;
		var top = 0;
		try {
			if (typeof view.getBoundingClientRect === 'function') {
				top = Math.max(0, Math.round(view.getBoundingClientRect().top));
			}
		} catch (e) { top = 0; }
		var targetViewH = Math.max(240, Math.floor(vh - top - 8));
		var headerEl = view.querySelector ? view.querySelector('.layui-table-header') : null;
		var pageEl = view.querySelector ? view.querySelector('.layui-table-page') : null;
		var totalEl = view.querySelector ? view.querySelector('.layui-table-total') : null;
		var mainBody = view.querySelector ? view.querySelector('.layui-table-main') : null;
		var headerH = (headerEl && headerEl.offsetHeight) || 39;
		var pageH = (pageEl && pageEl.offsetHeight) || 41;
		var totalH = (totalEl && totalEl.offsetHeight) || 0;
		var bodyH = Math.max(120, targetViewH - headerH - pageH - totalH - 2);

		view.style.height = targetViewH + 'px';
		view.style.marginBottom = '0';
		if (view.setAttribute) view.setAttribute('data-dsh-fitted', '1');
		if (mainBody && mainBody.style) {
			mainBody.style.height = bodyH + 'px';
			var hScroll = Math.max(0, Number(mainBody.offsetHeight || 0) - Number(mainBody.clientHeight || 0));
			var fixedBoxes = view.querySelectorAll ? view.querySelectorAll('.layui-table-fixed') : [];
			for (var i = 0; i < fixedBoxes.length; i += 1) {
				var fb = fixedBoxes[i].querySelector ? fixedBoxes[i].querySelector('.layui-table-body') : null;
				if (fb && fb.style) {
					fb.style.height = Math.max(100, bodyH - hScroll) + 'px';
				}
			}
		}
		if (document.body && document.body.style) {
			document.body.style.paddingBottom = '0';
			document.body.style.marginBottom = '0';
		}
		return true;
	}

	function scheduleListTableSync() {
		if (listTableRefitTimer) window.clearTimeout(listTableRefitTimer);
		listTableRefitTimer = window.setTimeout(function () {
			listTableRefitTimer = null;
			applyListTableColumns();
			fitListTableHeight();
		}, 30);
	}

	function cellPlainText(td) {
		if (!td) return '';
		var cell = td.querySelector ? (td.querySelector('.layui-table-cell') || td) : td;
		return String(cell.textContent || '').trim();
	}

	function rowFieldText(tr, fieldName) {
		if (!tr || !tr.children) return '';
		for (var i = 0; i < tr.children.length; i += 1) {
			var td = tr.children[i];
			var f = String(td && td.getAttribute ? (td.getAttribute('data-field') || '') : '').trim();
			if (f === fieldName) return cellPlainText(td);
		}
		return '';
	}

	function bindListCellCopy() {
		if (!document.body || document.body.__dshCellCopyBound) return;
		document.body.__dshCellCopyBound = true;
		document.body.addEventListener('click', function (event) {
			if (!event || !event.target) return;
			try {
				if (typeof window.getSelection === 'function' && String(window.getSelection() || '').trim()) return;
			} catch (e) { /* ignore */ }
			var walk = event.target.nodeType === 1 ? event.target : event.target.parentElement;
			var td = null;
			var tr = null;
			while (walk && walk !== document.body) {
				var tag = String(walk.tagName || '').toLowerCase();
				if (tag === 'input' || tag === 'a' || tag === 'button' || String(walk.className || '').indexOf('dsh-multi-chk') >= 0) return;
				if (!td && tag === 'td') td = walk;
				if (tag === 'tr') { tr = walk; break; }
				walk = walk.parentElement || walk.parentNode;
			}
			if (!td || !td.getAttribute) return;
			var field = String(td.getAttribute('data-field') || '').trim();
			if (!LIST_COPY_FIELDS[field]) return;
			var out = '';
			if (field === 'number_code') {
				var rowData = {
					number_code: cellPlainText(td),
					real_name: rowFieldText(tr, 'real_name'),
					wechat_username: rowFieldText(tr, 'wechat_username'),
					boss_username: rowFieldText(tr, 'boss_username'),
				};
				out = formatNumberCopyText(rowData, readListNumCopyMode());
			} else {
				var raw = cellPlainText(td);
				if (raw && raw !== '-' && raw !== '—' && raw !== '--') out = raw;
			}
			if (!out) return;
			if (copyTextFallback(out)) showCopyPop('已复制 ' + out, event.clientX, event.clientY);
		});
	}

	function setupListEnhancements() {
		if (!byId(document, 'search_form_PageList')) return false;
		ensureListEnhanceStyles();
		mountQuickFilterBar();
		applyListFilterFold();
		syncNumCopyModeUi();
		bindSearchEnter();
		bindListCellCopy();
		bindDashboardCardMessageBridge();
		ensureDefaultSortInitialReload();
		applyListTableColumns();
		fitListTableHeight();
		if (!window.__dshListResizeBound) {
			window.__dshListResizeBound = true;
			window.addEventListener('resize', function () { scheduleListTableSync(); });
			window.setTimeout(scheduleListTableSync, 150);
			window.setTimeout(scheduleListTableSync, 600);
			window.setTimeout(scheduleListTableSync, 1400);
		}
		if (typeof MutationObserver === 'function' && document.body && !listTableObserver) {
			try {
				listTableObserver = new MutationObserver(function (mutations) {
					if (listTableReordering) return;
					if (Array.isArray(mutations) && mutations.length) {
						var onlySelfPop = true;
						for (var mi = 0; mi < mutations.length; mi += 1) {
							var tgt = mutations[mi] && mutations[mi].target;
							var tid = tgt && tgt.id ? String(tgt.id) : '';
							if (tid !== 'dsh-copy-pop' && tid !== 'dsh-wx-tip') {
								var added = mutations[mi] && mutations[mi].addedNodes;
								var removed = mutations[mi] && mutations[mi].removedNodes;
								var hasMutNodes = Boolean((added && added.length) || (removed && removed.length));
								if (!hasMutNodes) {
									onlySelfPop = false;
								} else {
									var lists = [added, removed];
									for (var li = 0; li < lists.length && onlySelfPop; li += 1) {
										var list = lists[li];
										if (!list || !list.length) continue;
										for (var ai = 0; ai < list.length; ai += 1) {
											var aid = list[ai] && list[ai].id ? String(list[ai].id) : '';
											if (aid !== 'dsh-copy-pop' && aid !== 'dsh-wx-tip') { onlySelfPop = false; break; }
										}
									}
								}
							}
							if (!onlySelfPop) break;
						}
						if (onlySelfPop) return;
					}
					scheduleListTableSync();
				});
				listTableObserver.observe(document.body, { childList: true, subtree: true });
			} catch (e) { /* ignore */ }
		}
		return true;
	}

	/* ==================================================================
	 * 06 form —— 对外提供：yyUrl · askCount · nearestSlot · ensureFocusSubmit ·
	 *   watcher 注册表 · prefill · waitForForm（红字/聚焦/自动预填）
	 * ================================================================== */

	function yyUrl() {
		return '/Basic/ComponentAction/Post?req.synDataSource=' + encodeURIComponent(
			'GetYyCount,ViewPage.Project.PageFactory+Xianxiazp+YaoYuePost,ViewPage.Project,Version=1.0.0.0,Culture=neutral,PublicKeyToken=null');
	}

	/** 问网站：某个社区某天每个时段已经约了几个人（规则也在这段文字里）。 */
	function askCount(organizeId, date) {
		return siteFetch(yyUrl(), {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
			body: 'req.data_json=' + encodeURIComponent(JSON.stringify({ organize_id: organizeId, yy_interview_date: date })),
		}).then(function (r) {
			if (r && r.ok === false) return '';
			return r.json();
		}).then(function (j) {
			return j && j.code === 0 ? String(j.data) : '';
		}).catch(function () {
			return '';
		});
	}

	/**
	 * 往后看几天（默认 10 天，按天懒加载问到有位置就停）。
	 */
	var DAYS_AHEAD = 10;

	function nearestSlot(organizeId, opts) {
		var o = opts && typeof opts === 'object' ? opts : {};
		var now = new Date();
		var dates = [];
		for (var i = 0; i < DAYS_AHEAD; i += 1) {
			dates.push(isoOf(new Date(now.getTime() + i * 86400000)));
		}
		return pickSlotWithDateMode(dates, function (date) {
			return askCount(organizeId, date);
		}, { date: dates[0], hour: now.getHours(), minute: now.getMinutes() }, o.dateMode || 'auto', o.targetDate || '', {
			excludedSlotKeys: o.excludedSlotKeys || null,
			maxDays: o.maxDays || 0,
		});
	}

	function formFieldValues(doc) {
		var names = ['c_date', 'jd_user_sn', 'organize_id', 'zp_channel', 'post', 'gender',
			'wechat_username', 'boss_username', 'yy_interview_date', 'yy_hour', 'yy_min'];
		var out = {};
		names.forEach(function (name) {
			var nodes = doc.getElementsByName(name);
			if (!nodes || !nodes.length) return;
			var value = '';
			if (nodes[0].type === 'radio') {
				for (var i = 0; i < nodes.length; i += 1) { if (nodes[i].checked) value = nodes[i].value; }
			} else {
				value = String(nodes[0].value == null ? '' : nodes[0].value);
			}
			out[name] = value;
		});
		return out;
	}

	/** 获取表单所属的真正 window（优先 doc.defaultView 上挂有站点对象的一侧，退回同页 pageWindow）。 */
	function docWindow(doc) {
		var dv = null;
		try { if (doc && doc.defaultView) dv = doc.defaultView; } catch (error) { /* ignore */ }
		if (dv && (dv.page_post || dv.organize_id__function || dv.organize_id_0_function || dv.layui)) return dv;
		var pw = pageWindow();
		if (pw && (pw.page_post || pw.organize_id__function || pw.organize_id_0_function || (doc === document && pw.layui))) return pw;
		return dv || pw;
	}

	/** DOM 里填好的值 → 网站自己的缓存 `page_post.X.value`。 */
	function syncPagePost(doc) {
		var values = formFieldValues(doc);
		var w = docWindow(doc);
		var done = 0;
		if (w && w.page_post) {
			Object.keys(values).forEach(function (name) {
				if (!w.page_post[name] || typeof w.page_post[name] !== 'object') return;
				w.page_post[name].value = values[name];
				done += 1;
			});
		}
		if (done > 0) return true;
		return runInDoc(doc, '(function(v){try{if(typeof page_post==="undefined"||!page_post)return;'
			+ 'Object.keys(v).forEach(function(k){if(page_post[k]&&typeof page_post[k]==="object")page_post[k].value=v[k];});'
			+ '}catch(e){}})(' + JSON.stringify(values) + ');');
	}

	/** 写入红字余量提示与隐藏域 yy_count。 */
	function writeCountLabel(doc, text) {
		var txt = String(text || '').trim();
		if (!doc || !txt) return false;
		var label = byId(doc, 'label_yy_count_post');
		if (label) label.innerHTML = txt;
		var hidden = doc.getElementsByName ? doc.getElementsByName('yy_count') : null;
		if (hidden && hidden.length) {
			try { hidden[0].value = txt; } catch (e) { /* ignore */ }
		}
		return Boolean(label);
	}

	/** 兜底：若页面红字为空或缺少具体时段余量，直接写入已查到的占用或补查一次。 */
	function fillCountLabel(doc, prefetchedText) {
		var label = byId(doc, 'label_yy_count_post');
		if (!label) return;
		var curHtml = String(label.innerHTML || '').trim();
		if (/\d{1,2}:00-\d{1,2}:00/.test(curHtml)) return;
		var pre = String(prefetchedText || '').trim();
		if (/\d{1,2}:00-\d{1,2}:00/.test(pre)) {
			writeCountLabel(doc, pre);
			return;
		}
		if (curHtml) return;
		var orgs = doc.getElementsByName('organize_id');
		var org = orgs && orgs.length ? String(orgs[0].value || '') : '';
		if (!org) return;
		var days = doc.getElementsByName('yy_interview_date');
		var day = days && days.length ? String(days[0].value || '') : '';
		askCount(org, day || isoOf(new Date())).then(function (text) {
			if (!text) return;
			var lbl = byId(doc, 'label_yy_count_post');
			if (!lbl) return;
			var nowHtml = String(lbl.innerHTML || '').trim();
			if (/\d{1,2}:00-\d{1,2}:00/.test(nowHtml)) return;
			if (!nowHtml || /\d{1,2}:00-\d{1,2}:00/.test(text)) {
				writeCountLabel(doc, text);
				console.log('[邀约助手] 红字（每小时还剩几个）网站没刷，我们自己填上了');
			}
		}).catch(function () { /* 忽略网络异常 */ });
	}

	var focusSubmitDoc = null;

	function hasOpenSelectDropdown(doc) {
		try {
			var open = doc && doc.querySelector && doc.querySelector('.layui-form-select.layui-form-selected');
			if (!open) return false;
			if (open.classList && typeof open.classList.contains === 'function') {
				return open.classList.contains('layui-form-selected');
			}
			return String(open.className || '').indexOf('layui-form-selected') >= 0;
		} catch (e) {
			return false;
		}
	}

	function isSubmitBtnVisible(btn, doc) {
		if (!btn) return false;
		if (btn.style && btn.style.display === 'none') return false;
		try {
			var w = doc && doc.defaultView;
			if (w && typeof w.getComputedStyle === 'function') {
				var cs = w.getComputedStyle(btn);
				if (cs && cs.display === 'none') return false;
			}
		} catch (e) { /* ignore */ }
		return true;
	}

	function isUserEditingForm(doc) {
		try {
			var active = doc && doc.activeElement;
			var activeTag = active && active.tagName ? String(active.tagName).toLowerCase() : '';
			if ((activeTag === 'input' || activeTag === 'select' || activeTag === 'textarea') && active.id !== 'post_submit_post') {
				return true;
			}
		} catch (e) { /* ignore */ }
		return hasOpenSelectDropdown(doc);
	}

	function focusSubmit(doc) {
		if (!doc || focusSubmitDoc === doc) return false;
		// 若用户正在输入某个字段或已展开 Layui 下拉框（如手动把岗位改为「助播」），绝不抢走焦点
		if (isUserEditingForm(doc)) return false;
		var btn = byId(doc, 'post_submit_post');
		if (!btn || typeof btn.focus !== 'function' || !isSubmitBtnVisible(btn, doc)) return false;
		try {
			var w = doc.defaultView;
			if (w && typeof w.focus === 'function') w.focus();
		} catch (e) { /* ignore */ }
		try {
			btn.focus();
			if ('activeElement' in doc && doc.activeElement && doc.activeElement !== btn) {
				return false;
			}
			focusSubmitDoc = doc;
			console.log('[邀约助手] 焦点已放到「提交」上：核对一眼，回车就交');
			return true;
		} catch (error) {
			return false;
		}
	}

	/** 弹窗加载慢时，#post_submit_post 初始为 style="display:none"，等页面脚本把它 show() 出来后再自动补聚焦。 */
	function ensureFocusSubmit(doc) {
		if (!doc || focusSubmit(doc)) return;
		var tries = 0;
		var timer = window.setInterval(function () {
			tries += 1;
			if (focusSubmitDoc === doc || tries > 24) {
				window.clearInterval(timer);
				return;
			}
			var edited = doc.__dshUserEdited;
			if ((edited && Object.keys(edited).length) || isUserEditingForm(doc)) {
				window.clearInterval(timer);
				return;
			}
			if (focusSubmit(doc)) window.clearInterval(timer);
		}, 250);
		recordWatcher(doc, 'focusTimer', timer);
	}

	/** 让网站把那行红字刷出来；社区还没选就先不动。 */
	function refreshCount(doc, prefetchedText) {
		var orgs = doc.getElementsByName('organize_id');
		if (!orgs || !orgs.length || !String(orgs[0].value || '').trim()) return;
		syncPagePost(doc);
		var w = docWindow(doc);
		var needOptions = orgs[0].options && orgs[0].options.length <= 1;
		try {
			if (needOptions && w && typeof w.jd_user_sn__function === 'function') {
				w.jd_user_sn__function();
			}
		} catch (error) { /* 拉不到就算了：我们自己会补一个选项 */ }
		var called = false;
		['organize_id__function', 'yy_interview_date__function', 'organize_id_0_function', 'yy_interview_date_0_function']
			.forEach(function (name) {
				if (called) return;
				try { if (w && typeof w[name] === 'function') { w[name](); called = true; } } catch (error) { /* 换下一个 */ }
			});
		if (!called) {
			var bridged = runInDoc(doc, '(function(){try{'
				+ (needOptions ? 'if(typeof jd_user_sn__function==="function")jd_user_sn__function();' : '')
				+ 'var fns=["organize_id__function","yy_interview_date__function","organize_id_0_function","yy_interview_date_0_function"];'
				+ 'for(var i=0;i<fns.length;i+=1){if(typeof window[fns[i]]==="function"){window[fns[i]]();break;}}'
				+ '}catch(e){}})();');
			if (!bridged) console.log('[邀约助手] 无法向页面注入刷红字脚本，改为自己查一次');
		}
		window.setTimeout(function () { fillCountLabel(doc, prefetchedText); }, 1000);
	}

	/* ==================================================================
	 * 2 合 1 公共/工作台联动状态管理（防互相覆盖）
	 * ================================================================== */

	var claimedDocs = [];
	var watchersList = [];
	var clipOpening = false;
	var lastStats = null;

	function isClaimed(doc) {
		if (!doc) return false;
		try {
			if (doc.__dshWxClipClaimed) return true;
			return claimedDocs.indexOf(doc) >= 0;
		} catch (e) {
			return false;
		}
	}

	function isDocAlive(doc) {
		if (!doc) return false;
		try { return 'defaultView' in doc ? Boolean(doc.defaultView) : true; } catch (e) { return false; }
	}

	function pruneWatchersAndClaimed() {
		for (var ci = claimedDocs.length - 1; ci >= 0; ci -= 1) {
			if (!isDocAlive(claimedDocs[ci])) claimedDocs.splice(ci, 1);
		}
		for (var wi = watchersList.length - 1; wi >= 0; wi -= 1) {
			var wEntry = watchersList[wi];
			if (!wEntry || !isDocAlive(wEntry.doc)) {
				if (wEntry) {
					if (wEntry.formTimer) window.clearInterval(wEntry.formTimer);
					if (wEntry.slotTimer) window.clearInterval(wEntry.slotTimer);
					if (wEntry.focusTimer) window.clearInterval(wEntry.focusTimer);
					if (wEntry.placeComboTimer) window.clearInterval(wEntry.placeComboTimer);
				}
				watchersList.splice(wi, 1);
			}
		}
	}

	function recordWatcher(doc, key, id) {
		pruneWatchersAndClaimed();
		var entry = null;
		for (var i = 0; i < watchersList.length; i += 1) {
			if (watchersList[i].doc === doc) { entry = watchersList[i]; break; }
		}
		if (!entry) {
			entry = { doc: doc, formTimer: null, slotTimer: null, focusTimer: null, placeComboTimer: null };
			watchersList.push(entry);
		}
		if (entry[key]) window.clearInterval(entry[key]);
		entry[key] = id;
	}

	function stopWatchers(doc) {
		pruneWatchersAndClaimed();
		for (var i = 0; i < watchersList.length; i += 1) {
			if (watchersList[i].doc === doc) {
				if (watchersList[i].formTimer) window.clearInterval(watchersList[i].formTimer);
				if (watchersList[i].slotTimer) window.clearInterval(watchersList[i].slotTimer);
				if (watchersList[i].focusTimer) window.clearInterval(watchersList[i].focusTimer);
				watchersList[i].formTimer = null;
				watchersList[i].slotTimer = null;
				watchersList[i].focusTimer = null;
			}
		}
	}

	function claimDoc(doc) {
		if (!doc) return;
		pruneWatchersAndClaimed();
		try { doc.__dshWxClipClaimed = true; } catch (error) { /* ignore */ }
		if (claimedDocs.indexOf(doc) < 0) claimedDocs.push(doc);
		stopWatchers(doc);
	}

	/** 监听新增表单 `PostAction` 提交成功事件，立即把筛选线索交给顶层窗口速查并自动复制仅序号。 */
	function installPostCreateHook(doc) {
		if (!doc || doc.__dshPostCreateHooked) return;
		var path = doc.location && doc.location.pathname ? String(doc.location.pathname) : '';
		if (path.indexOf('Yaoyue/Post') < 0 && !byId(doc, 'post_submit_post')) return;
		doc.__dshPostCreateHooked = true;
		doc.addEventListener('dsh-wx-post-created', function (ev) {
			var criteria = parsePostCreatePayload(ev && ev.detail);
			if (!criteria) return;
			if (!readHomeAutoCopy()) return;
			if (isTopFrame()) {
				fetchCreatedEntryAndAutoCopy(criteria);
				return;
			}
			try {
				if (window.top && typeof window.top.postMessage === 'function') {
					window.top.postMessage('__dsh_wx_msg__:' + JSON.stringify({
						type: 'dsh-wx-post-created',
						criteria: criteria,
					}), '*');
					return;
				}
			} catch (e) { /* fallback */ }
			fetchCreatedEntryAndAutoCopy(criteria);
		});
		runInDoc(doc, '(function(){try{'
			+ 'if(window.__dshPostXhrHooked)return;window.__dshPostXhrHooked=true;'
			+ 'var xo=XMLHttpRequest.prototype.open,xs=XMLHttpRequest.prototype.send;'
			+ 'XMLHttpRequest.prototype.open=function(m,u){this.__dshPostU=String(u||"");return xo.apply(this,arguments);};'
			+ 'XMLHttpRequest.prototype.send=function(b){'
			+ 'var u=String(this.__dshPostU||"");'
			+ 'if(u.indexOf("/Basic/ComponentAction/Post")>=0&&u.indexOf("PostAction")>=0){'
			+ 'var bodyStr=typeof b==="string"?b:"";'
			+ 'this.addEventListener("load",function(){try{'
			+ 'if(this.status!==200)return;'
			+ 'var j=JSON.parse(this.responseText||"{}");'
			+ 'if(j&&j.code===0){document.dispatchEvent(new CustomEvent("dsh-wx-post-created",{detail:bodyStr}));}'
			+ '}catch(e){}});'
			+ '}'
			+ 'return xs.apply(this,arguments);'
			+ '};'
			+ '}catch(e){}})();');
	}

	/* ==================================================================
	 * 07 clip —— 对外提供：panel · runClip · begin（工作台联动 / 手动粘贴填入）
	 * ================================================================== */

	function panel() {
		var hostDoc = topDoc();
		var hostBody = hostDoc && hostDoc.body;
		if (!hostBody) return;
		var existing = byId(hostDoc, 'dsh-wx-paste-mask');
		if (existing) {
			var prevArea = existing.querySelector && existing.querySelector('textarea');
			if (prevArea && prevArea.focus) prevArea.focus();
			return;
		}
		var mask = hostDoc.createElement('div');
		mask.id = 'dsh-wx-paste-mask';
		mask.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:99998;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center';
		var box = hostDoc.createElement('div');
		box.style.cssText = 'width:min(560px,92vw);background:#fff;border-radius:10px;padding:14px 16px;font-size:13px;color:#222;box-shadow:0 8px 30px rgba(0,0,0,.28)';
		var title = hostDoc.createElement('div');
		title.style.cssText = 'font-weight:700;margin-bottom:6px';
		title.textContent = '把语音厅复制的「核心信息」粘进来';
		var hint = hostDoc.createElement('div');
		hint.style.cssText = 'color:#666;font-size:12px;margin-bottom:8px';
		hint.textContent = '是语音厅那颗「复制核心信息」给的 JSON（里面有 app 和 payload 两个词），不是「填表脚本」那一大段代码。'
			+ '　粘进来按回车就能填（Shift+回车 是换行，Esc 取消）。';
		var area = hostDoc.createElement('textarea');
		area.style.cssText = 'width:100%;box-sizing:border-box;height:150px;font-family:monospace;font-size:11px;padding:6px;border:1px solid #ccc;border-radius:6px';
		var foot = hostDoc.createElement('div');
		foot.style.cssText = 'text-align:right;margin-top:10px';
		var cancel = hostDoc.createElement('button');
		cancel.type = 'button';
		cancel.style.cssText = 'margin-right:8px;padding:6px 12px;cursor:pointer';
		cancel.textContent = '取消';
		var go = hostDoc.createElement('button');
		go.type = 'button';
		go.style.cssText = 'padding:6px 14px;background:#0a7;color:#fff;border:0;border-radius:6px;cursor:pointer';
		go.textContent = '填入';
		cancel.addEventListener('click', function () { mask.remove(); });
		go.addEventListener('click', function () { var text = area.value; mask.remove(); runClip(text); });
		area.addEventListener('keydown', function (event) {
			if (!event) return;
			if (event.key === 'Enter' && !event.shiftKey) {
				if (event.preventDefault) event.preventDefault();
				go.click();
				return;
			}
			if (event.key === 'Escape') {
				if (event.preventDefault) event.preventDefault();
				mask.remove();
			}
		});
		foot.appendChild(cancel);
		foot.appendChild(go);
		box.appendChild(title);
		box.appendChild(hint);
		box.appendChild(area);
		box.appendChild(foot);
		mask.appendChild(box);
		mask.addEventListener('click', function (event) { if (event.target === mask) mask.remove(); });
		hostBody.appendChild(mask);
		area.focus();
	}

	function report(slot, data, names) {
		var head = slot.ok
			? '已填好：' + names.base + ' / ' + names.community + '　预约 ' + data.yy_interview_date + ' ' + data.yy_hour + ':' + data.yy_min
			: '其它都填好了，但时间段没填：' + slot.error;
		toast(head + '（' + (slot.ok ? slot.reason : '要你自己定时间') + '）—— 核对后点「提交」', !slot.ok);
	}

	/**
	 * 通用一键填表入口（工作台粘贴与仪表盘快捷填表共用）：
	 * 查空档 → 打开/定位「新增」表单 → 填好全部字段 → 刷红字 → 聚焦「提交」（绝不自动提交）。
	 */
	function fillDraftInForm(basePayload, namesObj, slotOpts) {
		var base = basePayload && typeof basePayload === 'object' ? basePayload : {};
		var names = namesObj && typeof namesObj === 'object' ? namesObj : {};
		if (!base.organize_id) {
			toast('这条信息里没有社区（基地/社区没选），请先选好基地和社区', true);
			return Promise.resolve(false);
		}
		clipOpening = true;
		toast('正在问「' + (names.community || base.organize_id) + '」的可约时段…');
		return nearestSlot(base.organize_id, slotOpts).then(function (slot) {
			var data = {};
			Object.keys(base).forEach(function (k) { data[k] = base[k]; });
			if (!data.c_date) data.c_date = today();
			if (slot.ok) { data.yy_interview_date = slot.date; data.yy_hour = slot.hour; data.yy_min = slot.minute; }
			fillWhenReady(function (doc) {
				clipOpening = false;
				claimDoc(doc);
				var stats = fillForm(doc, data, names);
				lastStats = stats;
				console.log('[邀约助手] 写进去 ' + stats.written + ' 栏；这一页上没有的字段：', stats.missing);
				report(slot, data, names);
				watchForm(doc, data, names);
				if (typeof enhanceNativeFormPlaceSelects === 'function') enhanceNativeFormPlaceSelects(doc);
				if (slot.rawText) writeCountLabel(doc, slot.rawText);
				refreshCount(doc, slot.rawText);
				ensureFocusSubmit(doc);
			}, { form: WX_FORM, onFail: function (report2) {
				clipOpening = false;
				toast('没找到「新增」那张表单，所以什么都没填。现场已打到控制台。', true);
				if (report2) console.log('[邀约助手] 现场：\n' + report2);
			} });
			return true;
		}).catch(function (err) {
			clipOpening = false;
			toast('问占用的时候出错了：' + err + '（是不是这个页面没登录？）', true);
			return false;
		});
	}

	function runClip(text) {
		var clip = clipOf(text);
		if (!clip) {
			var head = String(text || '').trim().slice(0, 60);
			toast('这段不是「核心信息」——\n· 应该是语音厅里复制的那段 JSON；\n· 看着像一大段代码，那就是复制成「填表脚本」了。\n收到的开头：' + (head || '（空）'), true);
			return;
		}
		var base = clip.payload || {};
		if (!base.organize_id) { toast('这条信息里没有社区（基地/社区没选），回去重新生成一次', true); return; }
		fillDraftInForm(base, clip.names || {}, { dateMode: 'auto' });
	}

	/** 工作台是把页面切到 `…/Yaoyue/List#dsh-fill=时间戳` 来喊我们的（只改 hash，不刷新页面）。 */
	function armed() {
		try { return /(?:^|[#&])dsh-fill(?:=|&|$)/.test(String(location.hash || '')); } catch (error) { return false; }
	}

	function consumeHash() {
		try { history.replaceState(null, '', String(location.href).replace(/#.*$/, '')); } catch (error) { /* 清不掉也不要紧 */ }
	}

	function begin() {
		if (!armed()) return;
		if (!document.body) {
			if (!begin.__waitDom) {
				begin.__waitDom = true;
				document.addEventListener('DOMContentLoaded', begin);
			}
			return;
		}
		consumeHash();
		if (navigator.clipboard && navigator.clipboard.readText) {
			navigator.clipboard.readText().then(runClip, function (err) {
				console.log('[邀约助手] 读剪贴板被拒（' + err + '），弹粘贴框');
				panel();
			});
			return;
		}
		panel();
	}

	/* ==================================================================
	 * 手动点「新增」自动预填（无需工作台也可用）
	 * ================================================================== */

	function clearLegacyRemembered() {
		try {
			if (window.localStorage && typeof window.localStorage.removeItem === 'function') {
				window.localStorage.removeItem('wx-invite-helper-last');
			}
		} catch (e) { /* ignore */ }
	}

	function selectOf(doc, name) { return doc.querySelector('[name=' + name + ']'); }

	/** 页面自己的 layui 要好几秒才就绪；等它一就绪，再 render 一次，把界面刷成实际的值（若用户正展开下拉则顺延一拍）。 */
	function renderOnce(doc, state) {
		if (state.rendered) return;
		if (hasOpenSelectDropdown(doc)) return;
		try {
			if (doc.defaultView && doc.defaultView.layui && doc.defaultView.layui.form) {
				doc.defaultView.layui.form.render();
				state.rendered = true;
				return;
			}
		} catch (error) { /* 还没就绪或沙箱，下面走 runInDoc */ }
		var root = doc.documentElement;
		if (root && typeof root.removeAttribute === 'function') {
			try { root.removeAttribute('data-dsh-wx-rendered'); } catch (e) { /* ignore */ }
		}
		if (runInDoc(doc, 'try{if(typeof layui!=="undefined"&&layui&&layui.form){layui.form.render();if(document.documentElement)document.documentElement.setAttribute("data-dsh-wx-rendered","1");}}catch(e){}')) {
			if (!root || typeof root.getAttribute !== 'function' || root.getAttribute('data-dsh-wx-rendered') === '1') {
				state.rendered = true;
			}
		}
	}

	/**
	 * 盯着这张表单（两种触发共用）：
	 *   · 每隔 800ms 把**空着的固定值**补上（页面自己初始化时会把我们填的冲掉）；
	 *   · 一旦用户手动改过某栏（比如把岗位改成助播，或刻意清回「请选择」），该栏立即停手绝不覆盖；
	 *   · 顺便等 layui 就绪后 render 一次，让界面显示的就是实际的值。
	 */
	function watchForm(doc, keep, names) {
		var state = { rendered: false };
		var userEdited = {};
		var baseKeep = keep || {};
		if (doc && typeof doc.addEventListener === 'function' && !doc.__dshEditTracked) {
			doc.__dshEditTracked = true;
			doc.__dshUserEdited = userEdited;
			doc.addEventListener('change', function (e) {
				var el = e && e.target;
				var n = el && el.name ? String(el.name) : '';
				if (n) userEdited[n] = true;
			}, true);
			doc.addEventListener('click', function (e) {
				var cur = e && e.target;
				while (cur && cur !== doc.body) {
					var cls = String(cur.className || '');
					if (cls.indexOf('layui-form-select') >= 0) {
						var prev = cur.previousElementSibling;
						if (prev && prev.name) userEdited[String(prev.name)] = true;
						break;
					}
					cur = cur.parentElement || cur.parentNode;
				}
			}, true);
		}
		var ticks = 0;
		var id = window.setInterval(function () {
			try {
				ticks += 1;
				if (ticks > 150) { window.clearInterval(id); return; }
				if (!isDocAlive(doc) || !doc.querySelector || !doc.querySelector('[name=yy_interview_date]')) { window.clearInterval(id); return; }
				renderOnce(doc, state);
				var edited = doc.__dshUserEdited || userEdited;
				var filtered = {};
				var hasAny = false;
				Object.keys(baseKeep).forEach(function (k) {
					if (edited[k]) return;
					var nodes = doc.getElementsByName ? doc.getElementsByName(k) : null;
					if (nodes && nodes.length && nodes[0].type !== 'radio') {
						var curVal = String(nodes[0].value == null ? '' : nodes[0].value).trim();
						if (curVal && curVal !== String(baseKeep[k] == null ? '' : baseKeep[k]).trim()) {
							edited[k] = true;
							return;
						}
					}
					filtered[k] = baseKeep[k];
					hasAny = true;
				});
				if (!hasAny) return;
				var again = fillIfEmpty(doc, filtered, names || {});
				if (again && again.written) {
					console.log('[邀约助手] 页面把它冲掉了，又补回 ' + again.written + ' 栏');
				}
			} catch (e) {
				window.clearInterval(id);
			}
		}, 800);
		recordWatcher(doc, 'formTimer', id);
	}

	/**
	 * 盯着基地/社区：两个都选好了就去问最近的空档，把时间填上。
	 * 只在"基地+社区换了"或"时间还空着"的时候填 —— 人手选过的时间不抢。
	 */
	function watchSlot(doc) {
		var lastPair = '';
		var busy = false;
		var id = window.setInterval(function () {
			try {
				if (!isDocAlive(doc) || isClaimed(doc) || !doc.querySelector || !doc.querySelector('[name=yy_interview_date]')) {
					window.clearInterval(id);
					return;
				}
				var jd = selectOf(doc, 'jd_user_sn');
				var org = selectOf(doc, 'organize_id');
				var time = selectOf(doc, 'yy_interview_date');
				if (!jd || !org || !time) return;
				var pair = String(jd.value || '') + '|' + String(org.value || '');
				if (!jd.value || !org.value) return;
				if (busy) return;
				if (pair === lastPair && String(time.value || '').trim()) return;
				busy = true;
				nearestSlot(org.value).then(function (slot) {
					busy = false;
					if (!isDocAlive(doc) || isClaimed(doc)) return;
					lastPair = pair;
					if (!slot.ok) {
						syncPagePost(doc);
						toast('这几天都没空档：时间段要你自己定（' + slot.error + '）', true);
						return;
					}
					fillForm(doc, {
						yy_interview_date: slot.date, yy_hour: slot.hour, yy_min: slot.minute,
					}, {});
					syncPagePost(doc);
					if (slot.rawText) writeCountLabel(doc, slot.rawText);
					else refreshCount(doc);
					ensureFocusSubmit(doc);
					console.log('[邀约助手] 时间填好：' + slot.date + ' ' + slot.hour + ':' + slot.minute + '（' + slot.reason + '）');
					toast('时间已按最近空档填好：' + slot.date + ' ' + slot.hour + ':' + slot.minute + '\n（' + slot.reason + '）—— 核对后点「提交」');
				}).catch(function (err) {
					busy = false;
					console.log('[邀约助手] 问占用失败：' + err);
				});
			} catch (e) {
				window.clearInterval(id);
			}
		}, 800);
		recordWatcher(doc, 'slotTimer', id);
	}

	function prefill(doc) {
		if (isClaimed(doc)) return;
		clearLegacyRemembered();
		var now = today();
		var defaultPost = readHomePost();
		var want = {
			c_date: now,
			zp_channel: FIXED.channel,
			gender: FIXED.gender,
		};
		if (defaultPost) want.post = defaultPost;
		var stats = fillForm(doc, want, {});
		lastStats = stats;
		syncPagePost(doc);
		console.log('[邀约助手] 固定值写了 ' + stats.written + ' 栏（渠道=' + FIXED.channel + ' 岗位=' + (defaultPost || '不选择')
			+ ' 性别=' + FIXED.gender + ' 登记日期=' + now + '，基地/社区留白）；这一页上没有的：', stats.missing);
		watchForm(doc, want, {});
		watchSlot(doc);
		if (typeof enhanceNativeFormPlaceSelects === 'function') enhanceNativeFormPlaceSelects(doc);
	}

	/** 监听手动打开「新增」；工作台接管时跳过，绝不覆盖工作台数据。 */
	function waitForForm() {
		if (!isTopFrame()) return;
		var p = currentPath();
		if (p.indexOf('/Auth/Login') >= 0 || p.indexOf('/Interviewer/Log') >= 0) return;
		var seen = [];
		window.setInterval(function () {
			for (var si = seen.length - 1; si >= 0; si -= 1) {
				if (!isDocAlive(seen[si])) seen.splice(si, 1);
			}
			if (clipOpening) return;
			var doc = formDoc();
			if (!doc) return;
			if (isClaimed(doc) || seen.indexOf(doc) >= 0) return;
			seen.push(doc);
			prefill(doc);
		}, 1500);
	}

	/* ==================================================================
	 * 08a dash-net —— 仪表盘网络层：列表嗅探 · 元数据解析 · 6 并发无锁请求池 · 精简快照缓存 · 跨月日志核对 · 并发分页
	 * ================================================================== */

	var LIST_META_KEY = 'wx-invite-helper-list-meta';
	var HOME_CACHE_KEY = 'wx-invite-helper-home-cache';
	var HOME_CACHE_SCHEMA = 3;
	var HOME_GOAL_KEY = 'wx-invite-helper-home-goal';
	var HOME_POST_KEY = 'wx-invite-helper-post';
	var HOME_CHART_LABELS_KEY = 'wx-invite-helper-home-chart-labels';
	var HOME_SPLIT_KEY = 'wx-invite-helper-home-split';
	var HOME_AUTO_COPY_KEY = 'wx-invite-helper-auto-copy';
	var HOME_SPLIT_RATIO_KEY = 'wx-invite-helper-home-split-ratio';
	var HOME_CROSS_LOG_CACHE_KEY = 'wx-invite-helper-cross-log-cache';
	var HOME_DETAIL_SNAP_KEY = 'wx-invite-helper-detail-snap';
	var HOME_LOG_SIGN_KEY = 'wx-invite-helper-log-sign';
	var POST_OPTIONS = ['运营', '主播', '弹幕回复员', '运营助理', '中控', '管培生', '储备管理', '客服', '助播'];
	var LIST_PAGE_PATH = '/XianxiaZp/Yaoyue/List';

	function readHomeSplit() {
		return lsGet(HOME_SPLIT_KEY, null) !== '0';
	}

	function saveHomeSplit(on) {
		lsSet(HOME_SPLIT_KEY, on ? '1' : '0');
		return !!on;
	}

	function readHomeAutoCopy() {
		return lsGet(HOME_AUTO_COPY_KEY, null) !== '0';
	}

	function saveHomeAutoCopy(on) {
		lsSet(HOME_AUTO_COPY_KEY, on ? '1' : '0');
		return !!on;
	}

	function readHomeSplitRatio() {
		var n = Number(lsGet(HOME_SPLIT_RATIO_KEY, null));
		if (Number.isFinite(n) && n >= 28 && n <= 75) return Math.round(n * 10) / 10;
		return 50;
	}

	function saveHomeSplitRatio(pct) {
		var n = Number(pct);
		var clamped = Number.isFinite(n) ? Math.min(75, Math.max(28, n)) : 50;
		var val = Math.round(clamped * 10) / 10;
		lsSet(HOME_SPLIT_RATIO_KEY, String(val));
		return val;
	}

	function readHomeGoal() {
		var raw = lsGet(HOME_GOAL_KEY, null);
		var n = Number(raw);
		if (Number.isFinite(n) && n > 0) return Math.round(n);
		return 60;
	}

	function saveHomeGoal(val) {
		var n = Number(val);
		if (!Number.isFinite(n) || n <= 0) return 60;
		var g = Math.round(n);
		lsSet(HOME_GOAL_KEY, String(g));
		return g;
	}

	function readHomePost() {
		var raw = lsGet(HOME_POST_KEY, null);
		if (raw === null || raw === undefined) return String(FIXED.post || '');
		var v = String(raw).trim();
		if (v === '') return '';
		return POST_OPTIONS.indexOf(v) >= 0 ? v : String(FIXED.post || '');
	}

	function saveHomePost(val) {
		var v = String(val == null ? '' : val).trim();
		if (v !== '' && POST_OPTIONS.indexOf(v) < 0) v = String(FIXED.post || '');
		lsSet(HOME_POST_KEY, v);
		return v;
	}

	function installPageNetHook() {
		return runInPage('(function(){'
			+ 'if(window.__dshPageNetHooked)return;window.__dshPageNetHooked=true;'
			+ 'window.__dshBatchMode=Boolean(window.__dshBatchMode);'
			+ 'window.__dshBatchCaptured=window.__dshBatchCaptured||null;'
			+ 'window.__dshSniffEnabled=Boolean(window.__dshSniffEnabled);'
			+ 'window.__dshListOrderHook=Boolean(window.__dshListOrderHook);'
			+ 'window.__dshCardExtraSql=String(window.__dshCardExtraSql||"");'
			+ 'window.__dshForceDefaultSortOnce=Boolean(window.__dshForceDefaultSortOnce);'
			+ 'window.__dshListDefaultSortSeen=Boolean(window.__dshListDefaultSortSeen);'
			+ rewriteListDataRequestParams.toString() + ';'
			+ 'function saveFromUrl(u){try{'
			+ 'if(!window.__dshSniffEnabled)return;'
			+ 'var s=String(u||"");if(s.indexOf("/Basic/Component/ListData")<0)return;'
			+ 'var q=s.indexOf("?")>=0?s.slice(s.indexOf("?")+1):"";'
			+ 'var p={};q.split("&").forEach(function(pair){var i=pair.indexOf("=");if(i>0){p[decodeURIComponent(pair.slice(0,i))]=decodeURIComponent(pair.slice(i+1).replace(/\\+/g," "));}});'
			+ 'var prev={};try{prev=JSON.parse(localStorage.getItem(' + JSON.stringify(LIST_META_KEY) + ')||"{}")||{};}catch(e){}'
			+ 'if(p["req.synDataSource"])prev.synDataSource=p["req.synDataSource"];'
			+ 'if(p["req.out_para"]!=null)prev.outPara=p["req.out_para"];'
			+ 'if(p["req.out_para_sign"]!=null)prev.outParaSign=p["req.out_para_sign"];'
			+ 'if(p["req.attachFilterSql"]!=null)prev.attachFilterSql=p["req.attachFilterSql"];'
			+ 'if(p["req.data_json"]){try{var dj=JSON.parse(p["req.data_json"]);if(dj&&typeof dj==="object"){prev.baseDataJson=dj;prev.lastNonEmptyJson=dj;}}catch(e){}}'
			+ 'var snM=/(?:^|;\\s*)cook_user_user_sn=([^;]+)/.exec(String(document.cookie||""));'
			+ 'if(snM)prev.userSn=decodeURIComponent(snM[1]);'
			+ 'prev.capturedAt=Date.now();'
			+ 'localStorage.setItem(' + JSON.stringify(LIST_META_KEY) + ',JSON.stringify(prev));'
			+ '}catch(e){}}'
			+ 'function emitCap(obj){'
			+ 'window.__dshBatchCaptured=obj;'
			+ 'try{var n=document.documentElement||document.body;if(n&&n.setAttribute)n.setAttribute("data-dsh-batch-cap",JSON.stringify(obj));}catch(e){}'
			+ '}'
			+ 'if(typeof XMLHttpRequest!=="undefined"&&XMLHttpRequest.prototype){'
			+ 'var op=XMLHttpRequest.prototype.open,sr=XMLHttpRequest.prototype.setRequestHeader,sd=XMLHttpRequest.prototype.send;'
			+ 'XMLHttpRequest.prototype.open=function(m,u){'
			+ 'this.__dshM=m;this.__dshU=u;this.__dshH={};saveFromUrl(u);'
			+ 'this.__dshForceSort=false;'
			+ 'if(!this.__dshInternal&&window.__dshListOrderHook&&u&&String(u).indexOf("/Basic/Component/ListData")>=0){'
			+ 'var forceSort=Boolean(window.__dshForceDefaultSortOnce);'
			+ 'this.__dshForceSort=forceSort;'
			+ 'var nextU=rewriteListDataRequestParams(String(u),window.__dshCardExtraSql||"","modify_time desc",forceSort);'
			+ 'if(nextU!==String(u)){arguments[1]=nextU;this.__dshU=nextU;}'
			+ 'window.__dshListDefaultSortSeen=true;'
			+ '}'
			+ 'return op.apply(this,arguments);};'
			+ 'XMLHttpRequest.prototype.setRequestHeader=function(k,v){if(this.__dshH)this.__dshH[k]=v;return sr.apply(this,arguments);};'
			+ 'XMLHttpRequest.prototype.send=function(body){'
			+ 'if(window.__dshBatchMode&&this.__dshU&&String(this.__dshU).indexOf("ListData")<0){'
			+ 'emitCap({method:String(this.__dshM||"POST"),url:String(this.__dshU),headers:this.__dshH||{},body:body==null?undefined:String(body)});'
			+ 'return;}'
			+ 'if(!this.__dshInternal&&window.__dshListOrderHook&&this.__dshU&&String(this.__dshU).indexOf("/Basic/Component/ListData")>=0){'
			+ 'if(typeof body==="string"&&body){'
			+ 'var nextB=rewriteListDataRequestParams(body,window.__dshCardExtraSql||"","modify_time desc",Boolean(this.__dshForceSort));'
			+ 'if(nextB!==body){arguments[0]=nextB;}'
			+ '}'
			+ 'if(this.__dshForceSort){window.__dshForceDefaultSortOnce=false;this.__dshForceSort=false;}'
			+ 'window.__dshListDefaultSortSeen=true;'
			+ '}'
			+ 'return sd.apply(this,arguments);};'
			+ '}'
			+ 'if(typeof window.fetch==="function"){'
			+ 'var origF=window.fetch;'
			+ 'window.fetch=function(input,init){'
			+ 'var u=typeof input==="string"?input:(input&&input.url)||"";'
			+ 'saveFromUrl(u);'
			+ 'if(window.__dshBatchMode&&u&&u.indexOf("ListData")<0){'
			+ 'var opt=init||{};'
			+ 'emitCap({method:String(opt.method||"POST"),url:String(u),headers:opt.headers||{},body:opt.body==null?undefined:String(opt.body)});'
			+ 'return new Promise(function(){});}'
			+ 'return origF.apply(this,arguments);};'
			+ '}'
			+ '})();');
	}

	/** 在 `/XianxiaZp/Yaoyue/List` 页面内被动监听网站自身发出的 ListData 请求，记录其真实参数与表单结构。 */
	function installListSniffer() {
		var path = currentPath();
		if (path.indexOf('Yaoyue/List') < 0) return;
		installPageNetHook();
		runInPage('(function(){'
			+ 'window.__dshListOrderHook=true;'
			+ 'if(window.__dshWxSniffed)return;window.__dshWxSniffed=true;'
			+ 'window.__dshSniffEnabled=true;'
			+ 'function saveFormSnapshot(){try{'
			+ 'var form=document.querySelector("form");if(!form)return;'
			+ 'var clone=form.cloneNode(true);'
			+ 'var junk=clone.querySelectorAll("script,style,.layui-form-select");'
			+ 'for(var ji=0;ji<junk.length;ji+=1){if(junk[ji].parentNode)junk[ji].parentNode.removeChild(junk[ji]);}'
			+ 'var prev={};try{prev=JSON.parse(localStorage.getItem(' + JSON.stringify(LIST_META_KEY) + ')||"{}")||{};}catch(e){}'
			+ 'prev.formHtml=clone.outerHTML;'
			+ 'var snM=/(?:^|;\\s*)cook_user_user_sn=([^;]+)/.exec(String(document.cookie||""));'
			+ 'if(snM)prev.userSn=decodeURIComponent(snM[1]);'
			+ 'localStorage.setItem(' + JSON.stringify(LIST_META_KEY) + ',JSON.stringify(prev));'
			+ '}catch(e){}}'
			+ 'if(document.readyState==="complete"||document.readyState==="interactive")saveFormSnapshot();'
			+ 'else document.addEventListener("DOMContentLoaded",saveFormSnapshot);'
			+ '})();');
	}

	function readSniffedMeta() {
		return lsJson(LIST_META_KEY, {});
	}

	var cachedHtmlMeta = null;
	function resolveListMeta(forceFetch) {
		var rawSniffed = readSniffedMeta() || {};
		var curSn = readCookie('cook_user_user_sn');
		// 若本地缓存的嗅探结果属于另一个账号，则忽略其 attachFilterSql，防止跨账号串数据
		var sniffed = (curSn && rawSniffed.userSn && rawSniffed.userSn !== curSn) ? {} : rawSniffed;
		var mergeMeta = function (htmlMeta) {
			var hm = htmlMeta || {};
			var domMeta = sniffed.formHtml ? parseListMetaFromHtml(sniffed.formHtml) : {};
			var pick = function (a, b, fallback) { return a || b || fallback || ''; };
			var merged = {
				synDataSource: sniffed.synDataSource || hm.synDataSource || 'GetListData,ViewPage.Project.PageFactory+Xianxiazp+YaoYueList,ViewPage.Project,Version=1.0.0.0,Culture=neutral,PublicKeyToken=null',
				outPara: sniffed.outPara != null ? sniffed.outPara : (hm.outPara || '{}'),
				outParaSign: sniffed.outParaSign != null ? sniffed.outParaSign : (hm.outParaSign || ''),
				attachFilterSql: hm.attachFilterSql || (curSn ? ("wx_user_sn = '" + curSn + "'") : '') || sniffed.attachFilterSql || '',
				statusField: pick(hm.statusField, domMeta.statusField, 'status'),
				statusValues: (hm.statusValues && Object.keys(hm.statusValues).length) ? hm.statusValues : (domMeta.statusValues || {}),
				attendField: pick(hm.attendField, domMeta.attendField, 'is_attend'),
				attendValues: (hm.attendValues && Object.keys(hm.attendValues).length) ? hm.attendValues : (domMeta.attendValues || {}),
				interviewResultField: pick(hm.interviewResultField, domMeta.interviewResultField, ''),
				interviewResultValues: (hm.interviewResultValues && Object.keys(hm.interviewResultValues).length) ? hm.interviewResultValues : (domMeta.interviewResultValues || {}),
				dateTypeField: pick(hm.dateTypeField, domMeta.dateTypeField, ''),
				dateTypeInterview: pick(hm.dateTypeInterview, domMeta.dateTypeInterview, ''),
				dateTypeTraining: pick(hm.dateTypeTraining, domMeta.dateTypeTraining, '培训日期'),
				dateRangeField: pick(hm.dateRangeField, domMeta.dateRangeField, ''),
				dateRangeSep: hm.dateRangeSep || domMeta.dateRangeSep || ' - ',
				dateStartField: pick(hm.dateStartField, domMeta.dateStartField, ''),
				dateEndField: pick(hm.dateEndField, domMeta.dateEndField, ''),
				baseDataJson: {},
				hasLiveCapture: Boolean(sniffed.capturedAt),
			};
			var hBase = hm.baseDataJson || {};
			var dBase = domMeta.baseDataJson || {};
			var sBase = sniffed.baseDataJson || {};
			Object.keys(hBase).forEach(function (k) { merged.baseDataJson[k] = ''; });
			Object.keys(dBase).forEach(function (k) { merged.baseDataJson[k] = ''; });
			Object.keys(sBase).forEach(function (k) { merged.baseDataJson[k] = ''; });

			// 如果页面实时捕获过包含 YYYY-MM-DD 的两个日期字段，优先自动校准起止字段名
			var isoKeys = Object.keys(sBase).filter(function (k) { return /^\d{4}-\d{2}-\d{2}$/.test(String(sBase[k] || '').trim()); });
			if (isoKeys.length >= 2) {
				merged.dateStartField = isoKeys[0];
				merged.dateEndField = isoKeys[1];
			} else if (!merged.dateStartField && !merged.dateEndField) {
				var baseKeys = Object.keys(merged.baseDataJson);
				var sKey = null;
				var eKey = null;
				baseKeys.forEach(function (k) {
					if (!sKey && /start|begin|s_date|s_time|date_s|time_s|from|ks|_1$/i.test(k)) sKey = k;
					else if (!eKey && /end|stop|e_date|e_time|date_e|time_e|to|js|_2$/i.test(k)) eKey = k;
				});
				if (sKey && eKey) {
					merged.dateStartField = sKey;
					merged.dateEndField = eKey;
				}
			}

			return merged;
		};

		if (cachedHtmlMeta && !forceFetch) {
			return Promise.resolve(mergeMeta(cachedHtmlMeta));
		}
		if (!forceFetch && sniffed.parsedHtmlMeta && typeof sniffed.parsedHtmlMeta === 'object'
			&& (!curSn || !sniffed.parsedUserSn || sniffed.parsedUserSn === curSn)
			&& sniffed.parsedHtmlMeta.outParaSign) {
			cachedHtmlMeta = sniffed.parsedHtmlMeta;
			return Promise.resolve(mergeMeta(cachedHtmlMeta));
		}
		return siteFetch(LIST_PAGE_PATH, { credentials: 'same-origin' }).then(function (r) {
			if (!r || r.ok === false) throw new Error('HTTP ' + (r ? r.status : 'error'));
			return r.text();
		}).then(function (html) {
			cachedHtmlMeta = parseListMetaFromHtml(html);
			try {
				var prevMeta = readSniffedMeta();
				if (!prevMeta || typeof prevMeta !== 'object') prevMeta = {};
				prevMeta.parsedHtmlMeta = cachedHtmlMeta;
				prevMeta.parsedUserSn = curSn || '';
				lsSet(LIST_META_KEY, JSON.stringify(prevMeta));
			} catch (e) { /* ignore */ }
			return mergeMeta(cachedHtmlMeta);
		}).catch(function () {
			return mergeMeta(cachedHtmlMeta || {});
		});
	}

	var LIST_DATA_MAX_CONCURRENCY = 6;
	var listDataNeedsCreds = false;
	var listDataActive = 0;
	var listDataQueue = [];
	var cachedLogOutParaSign = String(lsGet(HOME_LOG_SIGN_KEY, '') || '').trim();

	function saveLogOutParaSign(sign) {
		var s = String(sign || '').trim();
		cachedLogOutParaSign = s;
		lsSet(HOME_LOG_SIGN_KEY, s);
	}

	function drainListDataQueue() {
		while (listDataActive < LIST_DATA_MAX_CONCURRENCY && listDataQueue.length) {
			var next = listDataQueue.shift();
			if (next) next();
		}
	}

	function scheduleListDataJob(fn) {
		return new Promise(function (resolve, reject) {
			var run = function () {
				listDataActive += 1;
				Promise.resolve().then(fn).then(function (val) {
					listDataActive -= 1;
					drainListDataQueue();
					resolve(val);
				}, function (err) {
					listDataActive -= 1;
					drainListDataQueue();
					reject(err);
				});
			};
			if (listDataActive < LIST_DATA_MAX_CONCURRENCY) run();
			else listDataQueue.push(run);
		});
	}

	function postListDataRaw(url, bodyObj, creds) {
		return siteFetch(url, {
			method: 'POST',
			credentials: creds,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(bodyObj),
		}).then(function (r) {
			if (!r || r.ok === false || r.redirected) {
				throw new Error('HTTP ' + (r ? r.status : 'error'));
			}
			return r.json();
		}).then(function (j) {
			if (!j || (j.code != null && Number(j.code) !== 0)) {
				throw new Error((j && j.msg) || '接口返回异常');
			}
			return j;
		});
	}

	/** 只读 ListData 请求：优先 credentials:'omit' 绕开 IIS ASP.NET Session 串行锁，遇异常自动回退 'same-origin' 并记住。 */
	function fetchListDataJson(url, bodyObj) {
		return scheduleListDataJob(function () {
			if (listDataNeedsCreds) return postListDataRaw(url, bodyObj, 'same-origin');
			return postListDataRaw(url, bodyObj, 'omit').catch(function () {
				listDataNeedsCreds = true;
				return postListDataRaw(url, bodyObj, 'same-origin');
			});
		});
	}

	function queryListPage(meta, spec, curPage, pageSize) {
		var dataJson = buildFilterJson(meta, spec);
		var url = buildListDataUrl(meta, dataJson, spec && spec.extraSql, spec && spec.orderBy);
		return fetchListDataJson(url, {
			'req.pager.summaryReq': {},
			'req.pager.curPage': curPage || 1,
			'req.pager.pageSize': pageSize || 1,
		}).then(function (j) {
			return {
				count: Number(j.count || 0),
				rows: Array.isArray(j.data) ? j.data : [],
			};
		});
	}

	function queryListCount(meta, spec) {
		return queryListPage(meta, spec, 1, 1).then(function (res) { return res.count; });
	}

	function readCrossCache() {
		var parsed = lsJson(HOME_CROSS_LOG_CACHE_KEY, null);
		return parsed && typeof parsed === 'object' ? parsed : {};
	}

	function writeCrossCache(cache) {
		lsSet(HOME_CROSS_LOG_CACHE_KEY, JSON.stringify(cache));
	}

	function currentAccountCacheKey() {
		return String(readCookie('cook_user_user_sn') || '').trim() || currentUserName() || 'anon';
	}

	function detailSnapKey(ym) {
		return currentAccountCacheKey() + '|' + String(ym || '').trim();
	}

	function readDetailSnapshot(ym) {
		var all = lsJson(HOME_DETAIL_SNAP_KEY, null);
		if (!all || typeof all !== 'object') return null;
		var key = detailSnapKey(ym);
		var entry = all[key];
		if (!entry || typeof entry !== 'object' || !entry.fp) return null;
		if (!Array.isArray(entry.monthAllRows) || !Array.isArray(entry.trainRows)) return null;
		return entry;
	}

	function writeDetailSnapshot(ym, payload) {
		try {
			var all = lsJson(HOME_DETAIL_SNAP_KEY, null);
			if (!all || typeof all !== 'object') all = {};
			var slimList = function (arr) {
				var out = [];
				var src = Array.isArray(arr) ? arr : [];
				for (var i = 0; i < src.length; i += 1) {
					var s = slimDetailRow(src[i]);
					if (s) out.push(s);
				}
				return out;
			};
			all[detailSnapKey(ym)] = {
				fp: String((payload && payload.fp) || ''),
				arrivedCount: Number((payload && payload.arrivedCount) || 0),
				truncated: Boolean(payload && payload.truncated),
				monthAllRows: slimList(payload && payload.monthAllRows),
				trainRows: slimList(payload && payload.trainRows),
				savedAt: Date.now(),
			};
			var keys = Object.keys(all);
			if (keys.length > 6) {
				keys.sort(function (a, b) {
					return Number((all[a] && all[a].savedAt) || 0) - Number((all[b] && all[b].savedAt) || 0);
				});
				for (var ki = 0; ki < keys.length - 6; ki += 1) delete all[keys[ki]];
			}
			lsSet(HOME_DETAIL_SNAP_KEY, JSON.stringify(all));
		} catch (e) { /* ignore quota errors */ }
	}

	function crossMonthScanKey(monthStart) {
		return 'month_scanned:' + currentAccountCacheKey() + ':' + String(monthStart || '').trim();
	}

	function readCachedMonthCrossResult(monthStart) {
		var parsed = readCrossCache();
		var entry = parsed[crossMonthScanKey(monthStart)];
		if (entry && typeof entry.count === 'number') {
			return {
				count: entry.count,
				ids: Array.isArray(entry.ids) ? entry.ids : [],
				names: Array.isArray(entry.names) ? entry.names : [],
				dates: entry.dates && typeof entry.dates === 'object' ? entry.dates : {},
			};
		}
		return null;
	}

	function saveCachedMonthCrossResult(monthStart, count, ids, names, dates) {
		var cache = readCrossCache();
		cache[crossMonthScanKey(monthStart)] = {
			count: Number(count || 0),
			ids: Array.isArray(ids) ? ids : [],
			names: Array.isArray(names) ? names : [],
			dates: dates && typeof dates === 'object' ? dates : {},
		};
		writeCrossCache(cache);
	}

	/** 拉取单条记录的操作日志数组（优先复用会话 out_para_sign，失效时退回拉 Log HTML）。 */
	function fetchEntryLogsById(id) {
		var logPagerBody = { 'req.pager.summaryReq': {}, 'req.pager.curPage': 1, 'req.pager.pageSize': 50 };
		var fetchByHtml = function () {
			return siteFetch('/XianxiaZp/Interviewer/Log?id=' + encodeURIComponent(id), { credentials: 'same-origin' }).then(function (r) {
				if (!r || r.ok === false) return '';
				return r.text();
			}).then(function (html) {
				var logUrl = parseLogListDataUrlFromHtml(html);
				if (!logUrl) return null;
				var sign = extractLogOutParaSign(logUrl);
				if (sign) saveLogOutParaSign(sign);
				return fetchListDataJson(logUrl, logPagerBody);
			});
		};
		if (cachedLogOutParaSign) {
			var fastUrl = buildLogListDataUrlWithSign(cachedLogOutParaSign, id);
			if (fastUrl) {
				return fetchListDataJson(fastUrl, logPagerBody).catch(function () {
					saveLogOutParaSign('');
					return fetchByHtml();
				});
			}
		}
		return fetchByHtml();
	}

	/** 查询单条记录的日志 ListData（同会话复用 out_para_sign 省去重复拉 HTML，多条并发核对，已判定过的写入本地缓存）。 */
	function fetchCrossMonthInvalidToValidCount(ids, monthStart, onProgress) {
		var list = Array.isArray(ids) ? ids : [];
		if (!list.length) return Promise.resolve({ count: 0, ids: [], dates: {} });
		var cache = readCrossCache();
		var cacheDirty = false;
		var validIds = [];
		var validDates = {};
		var missing = [];
		for (var i = 0; i < list.length; i += 1) {
			var cid = String(list[i] || '').trim();
			if (!cid) continue;
			var ck = monthStart + ':' + cid;
			var cv = cache[ck];
			if (typeof cv === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cv)) {
				validIds.push(cid);
				validDates[cid] = cv;
			} else if (cv === 0) {
				// 明确非跨月改判
			} else {
				missing.push(cid);
			}
		}
		if (!missing.length) return Promise.resolve({ count: validIds.length, ids: validIds, dates: validDates });

		var doneCount = 0;
		var checkOne = function (id) {
			return fetchEntryLogsById(id).then(function (j) {
				if (!j || !Array.isArray(j.data)) return;
				var hitYmd = crossMonthValidYmd(j.data, monthStart);
				cache[monthStart + ':' + id] = hitYmd || 0;
				cacheDirty = true;
				if (hitYmd) {
					validIds.push(id);
					validDates[id] = hitYmd;
				}
			}).catch(function () { /* 单条日志拉取失败不缓存也不影响主流程 */ }).then(function () {
				doneCount += 1;
				if (typeof onProgress === 'function') onProgress(doneCount, missing.length);
			});
		};

		var runAll;
		if (!cachedLogOutParaSign && missing.length > 1) {
			// 先拉首条拿一次 out_para_sign，剩余候选直接无 HTML 并发查 ListData
			runAll = checkOne(missing[0]).then(function () {
				return Promise.all(missing.slice(1).map(checkOne));
			});
		} else {
			runAll = Promise.all(missing.map(checkOne));
		}
		return runAll.then(function () {
			if (cacheDirty) {
				try {
					var keys = Object.keys(cache);
					if (keys.length > 200) {
						for (var ki = 0; ki < keys.length - 200; ki += 1) delete cache[keys[ki]];
					}
					writeCrossCache(cache);
				} catch (e) { /* ignore */ }
			}
			return { count: validIds.length, ids: validIds, dates: validDates };
		});
	}

	/**
	 * 核对目标月份 ym 内「状态为已培训/流失、modify_time 在本月、但 ruzhi_date 不在本月」的记录，
	 * 再通过条目日志确认本月确实发生了「培训」或「流失」操作（按账号 + id + modifyTime 缓存）。
	 */
	function fetchMonthOffDateJoinEvents(meta, ym) {
		var ymStr = String(ym || '').trim();
		var sql = buildMonthOffDateJoinCandidatesSql(ymStr);
		if (!meta || !sql) return Promise.resolve([]);
		return queryListRows(meta, { extraSql: sql, orderBy: 'modify_time desc' }, { pageSize: 50 }).then(function (res) {
			var candidates = collectOffDateJoinCandidates(res && res.rows, ymStr);
			if (!candidates.length) return [];
			var cache = readCrossCache();
			var cacheDirty = false;
			var accKey = currentAccountCacheKey();
			var keyOf = function (c) {
				return 'offdate:' + accKey + ':' + ymStr + ':' + c.id + ':' + c.modifyTime;
			};
			var hitsMap = {};
			var missing = [];
			for (var i = 0; i < candidates.length; i += 1) {
				var c = candidates[i];
				var cv = cache[keyOf(c)];
				if (cv && typeof cv === 'object' && cv.opType) {
					hitsMap[c.id] = cv;
				} else if (cv === 0) {
					// 已缓存明确排除（例如仅分厅/改备注）
				} else {
					missing.push(c);
				}
			}
			var checkOne = function (c) {
				return fetchEntryLogsById(c.id).then(function (j) {
					if (!j || !Array.isArray(j.data)) return;
					var ev = detectMonthJoinOrLostLogEvent(j.data, ymStr);
					cache[keyOf(c)] = ev || 0;
					cacheDirty = true;
					if (ev) hitsMap[c.id] = ev;
				}).catch(function () { /* 单条日志失败不缓存也不阻塞主流程 */ });
			};
			var runLogs;
			if (!missing.length) {
				runLogs = Promise.resolve();
			} else if (!cachedLogOutParaSign && missing.length > 1) {
				runLogs = checkOne(missing[0]).then(function () {
					return Promise.all(missing.slice(1).map(checkOne));
				});
			} else {
				runLogs = Promise.all(missing.map(checkOne));
			}
			return runLogs.then(function () {
				if (cacheDirty) {
					try {
						var keys = Object.keys(cache);
						if (keys.length > 260) {
							for (var ki = 0; ki < keys.length - 260; ki += 1) delete cache[keys[ki]];
						}
						writeCrossCache(cache);
					} catch (e) { /* ignore */ }
				}
				var out = [];
				for (var ci = 0; ci < candidates.length; ci += 1) {
					var cand = candidates[ci];
					var ev = hitsMap[cand.id];
					if (!ev) continue;
					out.push({
						id: cand.id,
						numberCode: cand.numberCode,
						name: cand.name,
						opType: ev.opType,
						opDate: ev.opDate || '',
						ruzhiDate: cand.ruzhiDate || '',
						modifyTime: cand.modifyTime || '',
					});
				}
				return out;
			});
		});
	}

	function assemblePagedRows(pagesMap, highestPage) {
		var out = [];
		var seen = {};
		for (var p = 1; p <= highestPage; p += 1) {
			var list = pagesMap[p];
			if (!Array.isArray(list)) continue;
			for (var i = 0; i < list.length; i += 1) {
				var r = list[i];
				if (!r) continue;
				if (r.id != null && String(r.id).trim() !== '') {
					var k = String(r.id).trim();
					if (seen[k]) continue;
					seen[k] = true;
				}
				out.push(r);
			}
		}
		return out;
	}

	/** 并发分页拉取明细：支持已知总数预估并发、首页动态补页、按页序去重拼接，并逐页回调 onPage 渐进出图。 */
	function queryListRows(meta, spec, optsOrPageSize, onPage) {
		var opts = (optsOrPageSize && typeof optsOrPageSize === 'object')
			? optsOrPageSize
			: { pageSize: optsOrPageSize, onPage: onPage };
		var pageSize = Number(opts.pageSize) > 0 ? Number(opts.pageSize) : 30;
		var knownCount = Number(opts.knownCount) > 0 ? Number(opts.knownCount) : 0;
		var cbOnPage = typeof opts.onPage === 'function' ? opts.onPage : (typeof onPage === 'function' ? onPage : null);
		var maxPages = 15;
		var estPages = knownCount > 0 ? Math.min(maxPages, Math.max(1, Math.ceil(knownCount / pageSize))) : 1;

		return new Promise(function (resolve, reject) {
			var pagesMap = {};
			var started = {};
			var totalCount = knownCount;
			var targetPages = estPages;
			var highestStarted = estPages;
			var donePages = 0;
			var inFlight = 0;
			var settled = false;

			var launchPage = function (p) {
				if (settled || started[p] || p > maxPages) return;
				started[p] = true;
				if (p > highestStarted) highestStarted = p;
				inFlight += 1;
				queryListPage(meta, spec, p, pageSize).then(function (res) {
					if (settled) return;
					inFlight -= 1;
					donePages += 1;
					pagesMap[p] = res.rows;
					if (p === 1 || res.count > totalCount) totalCount = res.count;
					if (p === 1) {
						var actualPages = (res.count > 0 && res.rows.length >= pageSize)
							? Math.min(maxPages, Math.ceil(res.count / pageSize))
							: 1;
						targetPages = Math.max(1, actualPages);
						for (var np = 2; np <= targetPages; np += 1) {
							launchPage(np);
						}
					}
					var accRows = assemblePagedRows(pagesMap, Math.max(targetPages, highestStarted));
					if (cbOnPage) {
						try { cbOnPage(accRows, totalCount, donePages, Math.max(targetPages, donePages)); } catch (e) { /* ignore */ }
					}
					if (inFlight === 0) {
						settled = true;
						resolve({
							count: totalCount,
							rows: accRows,
							truncated: totalCount > accRows.length && accRows.length > 0,
						});
					}
				}).catch(function (err) {
					if (settled) return;
					settled = true;
					reject(err);
				});
			};

			for (var sp = 1; sp <= estPages; sp += 1) {
				launchPage(sp);
			}
		});
	}

	/** 新增条目成功后速查最新记录并自动复制「仅序号」（2612-225 → 225），超时受手势限制时退回可点击提示条。 */
	function fetchCreatedEntryAndAutoCopy(criteria) {
		if (!criteria || !readHomeAutoCopy()) return Promise.resolve(false);
		var kw = String(criteria.wechat_username || criteria.boss_username || criteria.wechat_user_id || '').trim();
		var orgId = String(criteria.organize_id || '').trim();
		return resolveListMeta().then(function (meta) {
			var spec = { organizeId: orgId, keywords: kw };
			return queryListPage(meta, spec, 1, 5).then(function (res) {
				var row = pickNewestCreatedRow(res && res.rows, criteria);
				if (!row && kw) {
					return queryListPage(meta, { organizeId: orgId }, 1, 5).then(function (res2) {
						return pickNewestCreatedRow(res2 && res2.rows, criteria);
					});
				}
				return row;
			});
		}).then(function (row) {
			if (!row || !row.number_code) return false;
			var shortCode = formatNumberCopyText(row, 'only');
			if (!shortCode) return false;
			var copied = copyTextFallback(shortCode);
			showAutoCopyBanner(row.number_code, shortCode, copied);
			return copied;
		}).catch(function () {
			return false;
		});
	}

	/* ==================================================================
	 * 08b dash-ui —— 仪表盘界面层：样式 · 状态与汇总调度 · 双折线图 · 分屏拖拽 · 主页挂载与弹窗
	 * ================================================================== */
	function ensureHomeStyles() {
		ensureStyle('dsh-home-styles', ''
			+ '.layadmin-tabsbody-item[data-dsh-home="1"]{overflow-y:auto!important;overflow-x:hidden!important;-webkit-overflow-scrolling:touch}'
			+ '.dsh-header-home-btn.dsh-active{background:#eaf3ff!important;color:#1677ff!important;box-shadow:inset 0 0 0 1px #cfe4ff}'
			+ '#dsh-home-root{display:flex;flex-direction:column;padding:18px 20px 16px;background:#f4f6f9;min-height:100%;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937}'
			+ '#dsh-home-root .dsh-hd{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;padding:14px 18px;background:#fff;border-radius:10px;border:1px solid #e5e7eb;box-shadow:0 1px 3px rgba(0,0,0,.04)}'
			+ '#dsh-home-root .dsh-hd-left{display:flex;align-items:center;gap:10px;flex-wrap:wrap}'
			+ '#dsh-home-root .dsh-title{font-size:17px;font-weight:700;color:#111827}'
			+ '#dsh-home-root .dsh-badge{font-size:12px;padding:2px 9px;border-radius:999px;background:#eef6ff;color:#1677ff;border:1px solid #cfe4ff;font-weight:600}'
			+ '#dsh-home-root .dsh-status{font-size:12px;color:#6b7280}'
			+ '#dsh-home-root .dsh-status.bad{color:#b91c1c;font-weight:600}'
			+ '#dsh-home-root .dsh-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
			+ '#dsh-home-root .dsh-btn{padding:6px 12px;font-size:12px;font-weight:500;border-radius:8px;border:1px solid rgba(15,23,42,.11);background:linear-gradient(180deg,#fff 0%,#f8fafc 100%);color:#334155;cursor:pointer;line-height:1.4;box-shadow:inset 0 1px 0 #fff,inset 0 -1.5px 0 rgba(15,23,42,.05),0 1px 2px rgba(15,23,42,.06);transition:background .16s ease,border-color .16s ease,box-shadow .16s ease,transform .16s cubic-bezier(.22,1,.36,1),color .16s ease}'
			+ '#dsh-home-root .dsh-btn:hover:not(:disabled){color:#0f172a;border-color:rgba(15,23,42,.17);background:linear-gradient(180deg,#fff 0%,#f1f5f9 100%);transform:translateY(-1px);box-shadow:inset 0 1px 0 #fff,inset 0 -1.5px 0 rgba(15,23,42,.06),0 4px 8px -2px rgba(15,23,42,.09)}'
			+ '#dsh-home-root .dsh-btn:active:not(:disabled){transform:translateY(.5px);background:#f1f5f9;box-shadow:inset 0 1.5px 3px rgba(15,23,42,.1)}'
			+ '#dsh-home-root .dsh-btn.primary{background:linear-gradient(180deg,#3b82f6 0%,#1d63ed 100%);border-color:#1d63ed;color:#fff;font-weight:600;box-shadow:inset 0 1px 0 rgba(255,255,255,.35),inset 0 -1.5px 0 rgba(10,35,110,.22),0 1px 2px rgba(29,99,237,.25),0 4px 10px -2px rgba(37,99,235,.32)}'
			+ '#dsh-home-root .dsh-btn.primary:hover:not(:disabled){color:#fff;border-color:#1d63ed;background:linear-gradient(180deg,#4b8df8 0%,#256ef5 100%);transform:translateY(-1px);box-shadow:inset 0 1px 0 rgba(255,255,255,.45),inset 0 -1.5px 0 rgba(10,35,110,.2),0 6px 14px -3px rgba(37,99,235,.42)}'
			+ '#dsh-home-root .dsh-btn.primary:active:not(:disabled){transform:translateY(.5px);background:linear-gradient(180deg,#1d63ed 0%,#256ef5 100%);box-shadow:inset 0 2px 4px rgba(10,35,110,.35),0 1px 2px rgba(37,99,235,.2)}'
			+ '#dsh-home-root .dsh-btn:disabled{opacity:.55;cursor:not-allowed;transform:none}'
			+ '#dsh-home-root .dsh-seg{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:9px;background:#eef2f7;border:1px solid rgba(15,23,42,.07);box-shadow:inset 0 1.5px 3px rgba(15,23,42,.08)}'
			+ '#dsh-home-root .dsh-seg .dsh-btn{padding:4px 10px;border-radius:6px;border-color:transparent;background:transparent;box-shadow:none;color:#475569}'
			+ '#dsh-home-root .dsh-seg .dsh-btn:hover:not(:disabled){color:#0f172a;background:rgba(255,255,255,.55);border-color:transparent;transform:none;box-shadow:none}'
			+ '#dsh-home-root .dsh-seg .dsh-btn:active:not(:disabled){transform:none;background:rgba(255,255,255,.4);box-shadow:none}'
			+ '#dsh-home-root .dsh-seg .dsh-btn.primary{color:#1d4ed8;font-weight:600;border-color:rgba(15,23,42,.08);background:linear-gradient(180deg,#fff 0%,#f8fafc 100%);box-shadow:inset 0 1px 0 #fff,0 1px 3px rgba(15,23,42,.12),0 2px 6px -1px rgba(37,99,235,.16)}'
			+ '#dsh-home-root .dsh-seg .dsh-btn.primary:hover:not(:disabled){color:#1e40af;border-color:rgba(37,99,235,.22);background:linear-gradient(180deg,#fff 0%,#f8fafc 100%);transform:none;box-shadow:inset 0 1px 0 #fff,0 2px 5px rgba(15,23,42,.12),0 3px 8px -1px rgba(37,99,235,.22)}'
			+ '#dsh-home-root .dsh-seg .dsh-btn.primary:active:not(:disabled){transform:none;background:#f8fafc;box-shadow:inset 0 1px 2px rgba(15,23,42,.08)}'
			+ '#dsh-home-root .dsh-sec{background:#fff;border-radius:10px;border:1px solid #e5e7eb;padding:16px 18px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.03)}'
			+ '#dsh-home-root .dsh-sec-hd{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid #f1f5f9}'
			+ '#dsh-home-root .dsh-sec-title{font-size:14px;font-weight:700;color:#111827;display:flex;align-items:center;gap:8px}'
			+ '#dsh-home-root .dsh-sec-sub{font-size:12px;color:#6b7280;font-weight:400}'
			+ '#dsh-home-root .dsh-ctrl{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
			+ '#dsh-home-root .dsh-input{padding:4px 8px;font-size:12px;border:1px solid rgba(15,23,42,.13);border-radius:7px;color:#111827;background:#fff;box-shadow:inset 0 1px 2px rgba(15,23,42,.06);transition:border-color .16s ease,box-shadow .16s ease}'
			+ '#dsh-home-root .dsh-input:focus{outline:none;border-color:#3b82f6;box-shadow:inset 0 1px 2px rgba(15,23,42,.04),0 0 0 3px rgba(59,130,246,.16)}'
			+ '#dsh-home-root .dsh-month-wrap{position:relative;display:inline-flex;align-items:center}'
			+ '#dsh-home-root .dsh-month-btn{position:absolute;right:4px;top:50%;transform:translateY(-50%);border:0;background:transparent;padding:2px;cursor:pointer;color:#4b5563;display:inline-flex;align-items:center;justify-content:center;border-radius:4px}'
			+ '#dsh-home-root .dsh-month-btn:hover{color:#1d4ed8;background:#eff6ff}'
			+ '#dsh-home-root .dsh-month-pop{position:absolute;right:0;top:calc(100% + 4px);z-index:999999;width:196px;background:#fff;border:1px solid #d1d5db;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.12);padding:8px;box-sizing:border-box}'
			+ '#dsh-home-root .dsh-month-pop-hd{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;font-size:12px;font-weight:700;color:#111827}'
			+ '#dsh-home-root .dsh-month-pop-nav{border:1px solid #e5e7eb;background:#f9fafb;border-radius:4px;width:22px;height:22px;cursor:pointer;font-size:12px;line-height:1;color:#374151;padding:0}'
			+ '#dsh-home-root .dsh-month-pop-nav:hover{background:#eff6ff;color:#1d4ed8;border-color:#bfdbfe}'
			+ '#dsh-home-root .dsh-month-pop-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:4px}'
			+ '#dsh-home-root .dsh-month-pop-item{border:1px solid transparent;background:#f8fafc;border-radius:5px;padding:5px 0;font-size:12px;color:#374151;cursor:pointer;text-align:center}'
			+ '#dsh-home-root .dsh-month-pop-item:hover{background:#eff6ff;color:#1d4ed8}'
			+ '#dsh-home-root .dsh-month-pop-item.is-active{background:#2563eb;color:#fff;font-weight:600}'
			+ '#dsh-home-root .dsh-grid-3{display:grid;grid-template-columns:repeat(3,minmax(160px,1fr));gap:12px}'
			+ '#dsh-home-root .dsh-grid-2{display:grid;grid-template-columns:repeat(2,minmax(220px,1fr));gap:12px}'
			+ '#dsh-home-root .dsh-grid-4{display:grid;grid-template-columns:repeat(4,minmax(150px,1fr));gap:12px}'
			+ '#dsh-home-root .dsh-btn.dsh-btn-sm{padding:3px 10px;font-size:11px;border-radius:999px;font-weight:600}'
			+ '#dsh-home-root .dsh-btn.dsh-btn-sm.accent{background:linear-gradient(180deg,#eff6ff 0%,#dbeafe 100%);border-color:rgba(37,99,235,.24);color:#1d4ed8;box-shadow:inset 0 1px 0 rgba(255,255,255,.88),0 1px 2px rgba(15,23,42,.04)}'
			+ '#dsh-home-root .dsh-btn.dsh-btn-sm.accent:hover:not(:disabled){color:#1e40af;background:linear-gradient(180deg,#eff6ff 0%,#bfdbfe 100%);border-color:rgba(37,99,235,.34);box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 4px 10px -2px rgba(37,99,235,.24)}'
			+ '#dsh-home-root .dsh-grid-month{display:grid;grid-template-columns:2fr 3fr 2fr;gap:12px;overflow:visible}'
			+ '@media (max-width:780px){#dsh-home-root .dsh-grid-3,#dsh-home-root .dsh-grid-2,#dsh-home-root .dsh-grid-month{grid-template-columns:1fr}#dsh-home-root .dsh-grid-4{grid-template-columns:repeat(2,minmax(150px,1fr))}}'
			+ '@media (max-width:520px){#dsh-home-root .dsh-grid-4{grid-template-columns:1fr}}'
			+ '#dsh-home-root .dsh-card{position:relative;overflow:visible;background:#f8fafc;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px}'
			+ '#dsh-home-root .dsh-card[data-dsh-card]{cursor:pointer;transition:transform .14s ease,box-shadow .16s ease,border-color .16s ease}'
			+ '#dsh-home-root .dsh-card[data-dsh-card]:hover{transform:translateY(-1px);box-shadow:0 6px 16px -6px rgba(15,23,42,.18);border-color:#93c5fd}'
			+ '#dsh-home-root .dsh-card[data-dsh-card]:active{transform:translateY(0)}'
			+ '#dsh-home-root .dsh-card.is-card-active{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.22),0 8px 18px -8px rgba(37,99,235,.32)}'
			+ '#dsh-home-root .dsh-card.green.is-card-active{border-color:#059669;box-shadow:0 0 0 2px rgba(5,150,105,.22),0 8px 18px -8px rgba(5,150,105,.3)}'
			+ '#dsh-home-root .dsh-card.red.is-card-active{border-color:#dc2626;box-shadow:0 0 0 2px rgba(220,38,38,.22),0 8px 18px -8px rgba(220,38,38,.3)}'
			+ '#dsh-home-root .dsh-card.purple.is-card-active{border-color:#7c3aed;box-shadow:0 0 0 2px rgba(124,58,237,.22),0 8px 18px -8px rgba(124,58,237,.3)}'
			+ '#dsh-home-root .dsh-rate-art{position:absolute;top:-15px;right:10px;z-index:3;pointer-events:none;display:inline-flex;align-items:baseline;gap:4px;padding:2px 10px 3px;border-radius:999px;background:rgba(255,255,255,.94);border:1px solid rgba(15,23,42,.08);box-shadow:0 6px 16px rgba(15,23,42,.12);transform:rotate(-4deg);transform-origin:right center}'
			+ '#dsh-home-root .dsh-rate-art-lbl{font-size:11px;font-weight:700;letter-spacing:.08em;color:#475569;font-style:normal}'
			+ '#dsh-home-root .dsh-rate-art-val{font-family:Georgia,"Times New Roman","Songti SC",serif;font-size:24px;font-weight:900;font-style:italic;line-height:1;letter-spacing:-.03em;font-variant-numeric:tabular-nums}'
			+ '#dsh-home-root .dsh-rate-art.green{border-color:#a7f3d0;box-shadow:0 6px 16px rgba(5,150,105,.18)}'
			+ '#dsh-home-root .dsh-rate-art.green .dsh-rate-art-val{background:linear-gradient(135deg,#047857 0%,#10b981 55%,#059669 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:#059669;filter:drop-shadow(0 2px 4px rgba(5,150,105,.22))}'
			+ '#dsh-home-root .dsh-rate-art.accent{border-color:#bfdbfe;box-shadow:0 6px 16px rgba(29,78,216,.18)}'
			+ '#dsh-home-root .dsh-rate-art.accent .dsh-rate-art-val{background:linear-gradient(135deg,#1d4ed8 0%,#3b82f6 52%,#6366f1 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:#1d4ed8;filter:drop-shadow(0 2px 4px rgba(29,78,216,.22))}'
			+ '#dsh-home-root .dsh-card.accent{background:#eff6ff;border-color:#bfdbfe}'
			+ '#dsh-home-root .dsh-card.green{background:#ecfdf5;border-color:#a7f3d0}'
			+ '#dsh-home-root .dsh-card.red{background:#fef2f2;border-color:#fecaca}'
			+ '#dsh-home-root .dsh-card.purple{background:#f5f3ff;border-color:#ddd6fe}'
			+ '#dsh-home-root .dsh-card-label{font-size:12px;color:#4b5563;margin-bottom:8px;font-weight:600}'
			+ '#dsh-home-root .dsh-card-val-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px}'
			+ '#dsh-home-root .dsh-month-joined-row{align-items:center;gap:6px 8px}'
			+ '#dsh-home-root .dsh-offdate-pills{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}'
			+ '#dsh-home-root .dsh-offdate-pills:empty{display:none}'
			+ '#dsh-home-root .dsh-offdate-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.45;background:rgba(255,255,255,.88);border:1px solid #a7f3d0;color:#065f46;white-space:nowrap;transition:transform .14s ease,box-shadow .14s ease,background .14s ease,border-color .14s ease,color .14s ease}'
			+ '#dsh-home-root .dsh-offdate-pill.is-lost{border-color:#fecaca;color:#b91c1c;background:rgba(255,255,255,.92)}'
			+ '#dsh-home-root .dsh-offdate-pill[data-dsh-offdate-pill]{cursor:pointer}'
			+ '#dsh-home-root .dsh-offdate-pill[data-dsh-offdate-pill]:not(.is-pill-active):hover{transform:translateY(-1px);box-shadow:0 3px 8px -2px rgba(5,150,105,.28);border-color:#059669;background:#fff}'
			+ '#dsh-home-root .dsh-offdate-pill.is-lost[data-dsh-offdate-pill]:not(.is-pill-active):hover{box-shadow:0 3px 8px -2px rgba(220,38,38,.25);border-color:#dc2626}'
			+ '#dsh-home-root .dsh-offdate-pill.is-pill-active{background:#059669;color:#fff;border-color:#047857}'
			+ '#dsh-home-root .dsh-offdate-pill.is-pill-active[data-dsh-offdate-pill]:hover{transform:translateY(-1px);background:#047857;color:#fff;border-color:#065f46;box-shadow:0 3px 8px -2px rgba(5,150,105,.35)}'
			+ '#dsh-home-root .dsh-offdate-pill.is-lost.is-pill-active{background:#dc2626;color:#fff;border-color:#b91c1c}'
			+ '#dsh-home-root .dsh-offdate-pill.is-lost.is-pill-active[data-dsh-offdate-pill]:hover{transform:translateY(-1px);background:#b91c1c;color:#fff;border-color:#991b1b;box-shadow:0 3px 8px -2px rgba(220,38,38,.35)}'
			+ '#dsh-home-root .dsh-card-val{font-size:28px;font-weight:700;color:#111827;line-height:1.1;font-variant-numeric:tabular-nums}'
			+ '#dsh-home-root .dsh-card.accent .dsh-card-val{color:#1d4ed8}'
			+ '#dsh-home-root .dsh-card.green .dsh-card-val{color:#047857}'
			+ '#dsh-home-root .dsh-card.red .dsh-card-val{color:#ef4444}'
			+ '#dsh-home-root .dsh-card.purple .dsh-card-val{color:#7c3aed}'
			+ '#dsh-home-root .dsh-formula{font-size:12px;color:#6b7280;font-variant-numeric:tabular-nums}'
			+ '#dsh-home-root .dsh-card-foot{margin-top:6px;font-size:11px;color:#6b7280;line-height:1.5}'
			+ '#dsh-home-root.dsh-hide-nums .dsh-card-foot,#dsh-home-root.dsh-hide-nums .dsh-formula,#dsh-home-root.dsh-hide-nums .dsh-chart-num{display:none}'
			+ '#dsh-home-root .dsh-sec-hint{font-size:12px;color:#1677ff;font-weight:500}'
			+ '#dsh-home-root .dsh-chart-area{position:relative;flex:1 1 auto;display:flex;flex-direction:column;margin:4px 0 0;padding:22px 0 0;background:transparent;border:none;min-height:362px}'
			+ '#dsh-home-root .dsh-chart-keys{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;gap:8px;font-size:11px;line-height:1;pointer-events:auto}'
			+ '#dsh-home-root .dsh-chart-key--target{margin-right:auto}'
			+ '#dsh-home-root .dsh-chart-keys .dsh-btn{padding:2px 9px;font-size:11px;line-height:1.3}'
			+ '#dsh-home-root .dsh-chart-keys .dsh-btn.is-active{background:linear-gradient(180deg,#eff6ff 0%,#dbeafe 100%);color:#1d4ed8;border-color:rgba(37,99,235,.24);box-shadow:inset 0 1px 0 rgba(255,255,255,.88),0 1px 2px rgba(15,23,42,.04)}'
			+ '#dsh-home-root .dsh-chart-keys .dsh-btn.is-active:hover:not(:disabled){color:#1e40af;border-color:rgba(37,99,235,.34);box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 4px 10px -2px rgba(37,99,235,.24)}'
			+ '#dsh-home-root .dsh-auto-switch{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:999px;border:1px solid #d1d5db;background:#f3f4f6;color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.03em;cursor:pointer;transition:all .15s ease;line-height:1.2}'
			+ '#dsh-home-root .dsh-auto-switch-dot{width:8px;height:8px;border-radius:999px;background:#9ca3af;transition:background .15s ease}'
			+ '#dsh-home-root .dsh-auto-switch.is-on{background:#ecfdf5;border-color:#6ee7b7;color:#047857}'
			+ '#dsh-home-root .dsh-auto-switch.is-on .dsh-auto-switch-dot{background:#10b981}'
			+ '#dsh-home-root .dsh-chart-num{font-size:10px;font-weight:700;font-variant-numeric:tabular-nums;paint-order:stroke;stroke:#fff;stroke-width:3px;stroke-linejoin:round;pointer-events:none}'
			+ '#dsh-home-root .dsh-chart-num.effect{fill:#1d4ed8}'
			+ '#dsh-home-root .dsh-chart-num.daily{fill:#3b82f6}'
			+ '.dsh-home-split{display:flex;width:100%;height:100%;min-height:100%;align-items:stretch;box-sizing:border-box;position:relative}'
			+ '.dsh-home-split-left{flex:0 0 50%;min-width:0;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;-ms-overflow-style:none}'
			+ '.dsh-home-split-left::-webkit-scrollbar{display:none;width:0;height:0}'
			+ '.dsh-home-split-left #dsh-home-root{padding:12px 14px}'
			+ '.dsh-home-split-resizer{flex:0 0 10px;width:10px;position:relative;cursor:col-resize;user-select:none;-webkit-user-select:none;background:#f4f6f9;display:flex;align-items:center;justify-content:center;transition:background .16s ease;z-index:5}'
			+ '.dsh-home-split-resizer::before{content:"";position:absolute;top:0;bottom:0;left:50%;width:1px;background:#e2e8f0;transform:translateX(-50%);transition:background .16s ease,width .16s ease}'
			+ '.dsh-home-split-resizer::after{content:"";position:relative;z-index:1;width:4px;height:40px;border-radius:999px;background:#cbd5e1;box-shadow:inset 0 1px 0 rgba(255,255,255,.7),0 1px 2px rgba(15,23,42,.08);transition:background .16s ease,height .16s ease,box-shadow .16s ease}'
			+ '.dsh-home-split-resizer:hover,.dsh-home-split.is-resizing .dsh-home-split-resizer{background:#eff6ff}'
			+ '.dsh-home-split-resizer:hover::before,.dsh-home-split.is-resizing .dsh-home-split-resizer::before{width:2px;background:#93c5fd}'
			+ '.dsh-home-split-resizer:hover::after,.dsh-home-split.is-resizing .dsh-home-split-resizer::after{height:56px;background:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.16)}'
			+ '.dsh-home-split-right{flex:1 1 0;min-width:0;background:#fff;display:flex;flex-direction:column}'
			+ '#dsh-home-split-iframe{width:100%;height:100%;min-height:680px;border:0;display:block;flex:1 1 auto}'
			+ '.dsh-home-split.is-resizing{user-select:none;-webkit-user-select:none;cursor:col-resize}'
			+ '.dsh-home-split.is-resizing #dsh-home-split-iframe{pointer-events:none}'
			+ '.dsh-home-split.is-single .dsh-home-split-left{flex:1 1 100%!important;scrollbar-width:auto;-ms-overflow-style:auto}'
			+ '.dsh-home-split.is-single .dsh-home-split-left::-webkit-scrollbar{display:block;width:auto;height:auto}'
			+ '.dsh-home-split.is-single .dsh-home-split-resizer,.dsh-home-split.is-single .dsh-home-split-right{display:none}'
			+ '@media (max-width:1024px){.dsh-home-split{flex-direction:column;height:auto}.dsh-home-split-left{flex:1 1 auto!important}.dsh-home-split-resizer{display:none}.dsh-home-split-right{border-top:1px solid #e5e7eb;min-height:680px}}'
			+ '#dsh-home-root .dsh-chart-key--effect{color:#1d4ed8;font-weight:600}'
			+ '#dsh-home-root .dsh-chart-key--daily{color:#3b82f6;font-weight:600}'
			+ '#dsh-home-root .dsh-chart-key--target{color:#6b7280}'
			+ '#dsh-home-root .dsh-chart-canvas{width:100%;flex:1 1 auto;min-height:340px;position:relative}'
			+ '#dsh-home-root .dsh-chart-svg{display:block;overflow:visible}'
			+ '#dsh-home-root .dsh-chart-line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}'
			+ '#dsh-home-root .dsh-chart-line.effect{stroke:#1d4ed8}'
			+ '#dsh-home-root .dsh-chart-dot.effect{fill:#1d4ed8;stroke:none}'
			+ '#dsh-home-root .dsh-chart-line.daily{stroke:#3b82f6}'
			+ '#dsh-home-root .dsh-chart-dot.daily{fill:#3b82f6;stroke:none}'
			+ '#dsh-home-root .dsh-chart-ref{stroke:#94a3b8;stroke-width:1.5;stroke-dasharray:6 5;opacity:.8}');
	}

	var activeMonthPop = null;
	var activeMonthControl = null;
	var monthPopDocHooked = false;

	function resetLoadingFlags() {
		dashState.loading = false;
		dashState.totalLoading = false;
		dashState.monthLoading = false;
		dashState.dayLoading = false;
	}

	var dashState = {
		month: monthRange(new Date()).ym,
		day: today(),
		goal: readHomeGoal(),
		post: readHomePost(),
		counts: {},
		loading: false,
		totalLoading: false,
		monthLoading: false,
		dayLoading: false,
		statusText: '未加载',
		statusBad: false,
		updatedAt: '',
		meta: null,
		runId: 0,
		pendingCopyYm: '',
		copyResetTimer: null,
		splitList: false,
		activeOffDateFilter: false,
	};

	function setDetailBtnState(text, autoRestore) {
		if (dashState.copyResetTimer) {
			try { window.clearTimeout(dashState.copyResetTimer); } catch (e) { /* ignore */ }
			dashState.copyResetTimer = null;
		}
		var btn = byId(document, 'dsh-hm-month-detail');
		if (!btn) return;
		btn.textContent = text;
		if (autoRestore) {
			dashState.copyResetTimer = window.setTimeout(function () {
				dashState.copyResetTimer = null;
				var b2 = byId(document, 'dsh-hm-month-detail');
				if (b2 && dashState.pendingCopyYm !== dashState.month) b2.textContent = '明细';
			}, 1800);
		}
	}

	function fmtVal(v) {
		return typeof v === 'number' && Number.isFinite(v) ? String(v) : '—';
	}

	function stopChartReplay() {
		if (dashState.chartReplayTimer) {
			try { window.clearInterval(dashState.chartReplayTimer); } catch (e) { /* ignore */ }
			dashState.chartReplayTimer = null;
		}
		dashState.chartReplayDay = 0;
		var btn = byId(document, 'dsh-hm-chart-replay');
		if (btn) {
			btn.className = 'dsh-btn dsh-btn-sm';
			btn.textContent = '历史轨迹';
		}
	}

	function drawDashboardChart(maxVisibleDays) {
		var canvas = byId(document, 'dsh-hm-chart-canvas');
		var targetKey = byId(document, 'dsh-hm-chart-target-key');
		var baseDaily = dashState.counts.monthDaily || {};
		var chartDaily = Object.keys(baseDaily).length > 0
			? mergeCrossDatesIntoDaily(baseDaily, dashState.counts.monthCrossDates || {}, dashState.month)
			: baseDaily;
		var model = buildMonthChartModel(chartDaily, dashState.month, today(), dashState.goal);
		if (targetKey) targetKey.textContent = model.targetLabel;
		if (!canvas) return;
		if (dashState.counts.monthChartYm !== dashState.month) return;
		if (!model.hasData) {
			canvas.innerHTML = '';
			return;
		}
		var visibleLimit = (typeof maxVisibleDays === 'number' && maxVisibleDays > 0)
			? maxVisibleDays
			: (dashState.chartReplayDay > 0 ? dashState.chartReplayDay : 0);
		var box = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
		var w = box && box.width >= 60 ? Math.round(box.width) : 860;
		var h = box && box.height >= 40 ? Math.round(box.height) : 340;
		var winH = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 0;
		if (box && winH > 0 && Number(box.top) > 0) {
			var modalMask = byId(document, 'dsh-home-modal');
			var bottomPad = modalMask ? (Math.round(winH * 0.04) + 20) : 22;
			var availH = Math.round(winH - box.top - bottomPad);
			h = availH > 340 ? availH : Math.max(h, 340);
		}
		h = Math.max(h, 340);
		try { if (canvas.style) canvas.style.height = h + 'px'; } catch (error) { /* ignore */ }
		// 高度撑开后若右侧出现纵向滚动条，重新量一次可用宽度以免最右侧圆点被挤压溢出
		var boxAfter = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
		if (boxAfter && boxAfter.width >= 60) w = Math.round(boxAfter.width);
		var pad = 4;
		var innerW = w - pad * 2;
		var innerH = h - pad * 2;
		var xOf = function (day) {
			if (model.totalDays <= 1) return pad + innerW / 2;
			return pad + ((day - 1) / (model.totalDays - 1)) * innerW;
		};
		var yOf = function (val) {
			return pad + innerH - (val / model.top) * innerH;
		};
		var ref = model.reference;
		var body = '<line class="dsh-chart-ref" x1="' + xOf(ref.from.day).toFixed(1)
			+ '" y1="' + yOf(ref.from.value).toFixed(1)
			+ '" x2="' + xOf(ref.to.day).toFixed(1)
			+ '" y2="' + yOf(ref.to.value).toFixed(1) + '"></line>';

		var drawSeries = function (cls, points, label) {
			var pts = visibleLimit > 0 ? points.slice(0, visibleLimit) : points;
			var coords = [];
			var dots = '';
			var nums = '';
			for (var i = 0; i < pts.length; i += 1) {
				var pt = pts[i];
				var cx = xOf(pt.day);
				var cy = yOf(pt.value);
				coords.push(cx.toFixed(1) + ',' + cy.toFixed(1));
				var dd = pad2(pt.day);
				dots += '<circle class="dsh-chart-dot ' + cls + '" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="3.5">'
					+ '<title>' + dashState.month + '-' + dd + '：' + label + ' ' + pt.value + '</title></circle>';
				if (dashState.showChartLabels && (cls === 'effect' || pt.value > 0)) {
					var ny = cls === 'effect' ? Math.max(12, cy - 8) : Math.min(h - 4, cy - 7);
					nums += '<text class="dsh-chart-num ' + cls + '" x="' + cx.toFixed(1) + '" y="' + ny.toFixed(1) + '" text-anchor="middle">' + pt.value + '</text>';
				}
			}
			if (coords.length > 1) {
				body += '<polyline class="dsh-chart-line ' + cls + '" points="' + coords.join(' ') + '"></polyline>';
			}
			body += dots + nums;
		};
		drawSeries('daily', model.dailyPoints, '当日有效');
		drawSeries('effect', model.cumulativePoints, '累计有效');

		canvas.innerHTML = '<svg class="dsh-chart-svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h
			+ '" style="overflow:visible" aria-hidden="true">' + body + '</svg>';
	}

	function paintDashboard() {
		var root = byId(document, 'dsh-home-root');
		if (!root) return;
		var s = summarizeDashboard(dashState.counts);
		var mr = monthRange(dashState.month);

		var setText = function (id, txt) {
			var el = byId(document, id);
			if (el) el.textContent = txt;
		};
		setText('dsh-hm-total-trained', dashState.totalLoading && s.totalTrained === null ? '…' : fmtVal(s.totalTrained));
		setText('dsh-hm-total-lost', dashState.totalLoading && s.totalLost === null ? '…' : fmtVal(s.totalLost));
		setText('dsh-hm-total-joined', dashState.totalLoading && s.totalJoined === null ? '…' : fmtVal(s.totalJoined));

		setText('dsh-hm-month-range', mr.shortStart + ' ~ ' + mr.shortEnd);
		setText('dsh-hm-month-status', dashState.monthLoading
			? '月报数据查询中…'
			: (dashState.counts.monthTruncatedNote || ''));
		var mjTrained = s.monthTrainTrained !== null ? s.monthTrainTrained : s.monthTrained;
		var mjLost = s.monthTrainLost !== null ? s.monthTrainLost : s.monthLost;
		setText('dsh-hm-month-joined', dashState.monthLoading && s.monthJoined === null ? '…' : fmtVal(s.monthJoined));
		setText('dsh-hm-month-joined-sub', s.monthJoined === null ? '培训日期：已培训 + 流失' : ('培训日期：已培训 ' + mjTrained + ' + 流失 ' + mjLost));
		var offDateBox = byId(document, 'dsh-hm-month-offdate-pills');
		if (offDateBox) {
			var offList = Array.isArray(dashState.counts.monthOffDateJoins) ? dashState.counts.monthOffDateJoins : [];
			offDateBox.textContent = '';
			for (var oi = 0; oi < offList.length; oi += 1) {
				var item = offList[oi];
				if (!item || !item.name) continue;
				var pill = document.createElement('span');
				var isLostOp = item.opType === '流失';
				pill.className = 'dsh-offdate-pill'
					+ (isLostOp ? ' is-lost' : '')
					+ (dashState.activeOffDateFilter ? ' is-pill-active' : '');
				pill.textContent = item.name + '·' + (item.opType || '异动');
				var tipParts = [];
				if (item.numberCode) tipParts.push(item.numberCode);
				tipParts.push('原培训日期：' + (item.ruzhiDate || '未填'));
				tipParts.push('本月' + (item.opType || '操作') + '：' + (item.opDate || String(item.modifyTime || '').slice(0, 10)));
				tipParts.push('不计入本月入职');
				if (dashState.splitList) {
					pill.setAttribute('data-dsh-offdate-pill', '1');
					tipParts.push('点击在右侧查看全部此类异动');
				}
				pill.title = tipParts.join(' · ');
				offDateBox.appendChild(pill);
			}
		}
		setText('dsh-hm-month-join-rate', dashState.monthLoading && s.monthJoinRate === '—' ? '…' : s.monthJoinRate);
		setText('dsh-hm-month-valid', dashState.monthLoading && s.monthValid === null ? '…' : fmtVal(s.monthValid));
		setText('dsh-hm-month-valid-rate', dashState.monthLoading && s.monthValidRate === '—' ? '…' : s.monthValidRate);
		setText('dsh-hm-month-valid-formula', s.monthValidFormula ? ('（' + s.monthValidFormula + '）') : '');
		var crossNameSuffix = (s.monthCrossNames && s.monthCrossNames.length) ? ('（' + s.monthCrossNames.join('、') + '）') : '';
		setText('dsh-hm-month-valid-sub', s.monthValid === null
			? '已培训 + 流失 + 等待培训 + 取消培训 + 面试拒绝'
			: (!s.monthValidFormula || s.monthTrained === null
				? ('点「明细」展开各状态分布' + (s.monthCrossValid && s.monthCrossValid > 0 ? ('（含跨月改有效 ' + s.monthCrossValid + '）' + crossNameSuffix) : ''))
				: ('已培训 ' + s.monthTrained + ' + 流失 ' + s.monthLost + ' + 等待培训 ' + s.monthWaitTrain + ' + 取消培训 ' + s.monthCancelTrain + ' + 面试拒绝 ' + s.monthReject
					+ (s.monthCrossValid && s.monthCrossValid > 0 ? (' + 跨月改有效 ' + s.monthCrossValid + crossNameSuffix) : ''))));
		setText('dsh-hm-month-arrived', dashState.monthLoading && s.monthArrived === null ? '…' : fmtVal(s.monthArrived));
		var mInvalidDisplay = (s.monthArrived !== null && s.monthValid !== null)
			? Math.max(0, s.monthArrived - s.monthValid)
			: s.monthInvalidAttend;
		setText('dsh-hm-month-arrived-sub', (s.monthValid !== null && mInvalidDisplay !== null)
			? ('有效 ' + s.monthValid + ' + 无效 ' + mInvalidDisplay)
			: '有效 + 无效');

		setText('dsh-hm-day-status', dashState.dayLoading ? '正在刷新日报…' : '');
		setText('dsh-hm-day-waiting', dashState.dayLoading && s.dayWaiting === null ? '…' : fmtVal(s.dayWaiting));
		setText('dsh-hm-day-waiting-breakdown', s.dayWaiting === null
			? (dashState.dayLoading ? '地点分布：查询中…' : '地点分布：—')
			: ('地点分布：' + (dashState.counts.dayWaitingBreakdown || '暂无')));
		setText('dsh-hm-day-interviewed', dashState.dayLoading && s.dayInterviewed === null ? '…' : fmtVal(s.dayInterviewed));
		setText('dsh-hm-day-interviewed-sub', '日期筛选 = 面试日期 = ' + dashState.day);
		setText('dsh-hm-day-interviewed-breakdown', s.dayInterviewed === null
			? (dashState.dayLoading ? '状态分布：查询中…' : '状态分布：—')
			: ('状态分布：' + (dashState.counts.dayInterviewedBreakdown || '暂无')));
		setText('dsh-hm-day-valid', dashState.dayLoading && s.dayValid === null ? '…' : fmtVal(s.dayValid));
		setText('dsh-hm-day-valid-sub', s.dayValid === null
			? (dashState.dayLoading ? '明细：查询中…' : '已培训 / 流失 / 等待培训 / 取消培训 / 面试拒绝')
			: ('明细：' + (dashState.counts.dayValidBreakdown || '暂无')));
		setText('dsh-hm-day-invalid', dashState.dayLoading && s.dayInvalid === null ? '…' : fmtVal(s.dayInvalid));

		var dayMatch = function (id, offsetDays) {
			var b = byId(document, id);
			if (!b) return;
			var targetIso = isoOf(new Date(Date.now() - offsetDays * 86400000));
			b.className = 'dsh-btn' + (dashState.day === targetIso ? ' primary' : '');
		};
		dayMatch('dsh-hm-day-today', 0);
		dayMatch('dsh-hm-day-yest', 1);
		dayMatch('dsh-hm-day-before', 2);

		var stEl = byId(document, 'dsh-hm-status');
		if (stEl) {
			stEl.textContent = dashState.statusText + (dashState.updatedAt && !dashState.loading ? (' · 更新于 ' + dashState.updatedAt) : '');
			stEl.className = 'dsh-status' + (dashState.statusBad ? ' bad' : '');
		}
		var refIds = ['dsh-hm-refresh', 'dsh-hm-refresh-total', 'dsh-hm-refresh-month', 'dsh-hm-refresh-day', 'dsh-hm-month-detail'];
		for (var ri = 0; ri < refIds.length; ri += 1) {
			var refEl = byId(document, refIds[ri]);
			if (refEl) refEl.disabled = dashState.loading;
		}
		drawDashboardChart();
	}

	var MONTH_FIELDS = [
		['monthTrained', 'raw'],
		['monthLost', 'raw'],
		['monthTrainTrained', 'raw'],
		['monthTrainLost', 'raw'],
		['monthWaitTrain', 'raw'],
		['monthCancelTrain', 'raw'],
		['monthReject', 'raw'],
		['monthCrossValid', 'raw'],
		['monthCrossNames', 'arr'],
		['monthCrossDates', 'obj'],
		['monthFastValid', 'raw'],
		['monthValidSource', 'str'],
		['monthInvalidAttend', 'raw'],
		['monthArrived', 'raw'],
		['monthDaily', 'obj'],
		['monthCommunityRows', 'arr'],
		['monthTruncatedNote', 'str'],
		['monthOffDateJoins', 'arr'],
	];

	function pickMonthFieldVal(src, key, norm) {
		var v = src ? src[key] : undefined;
		if (norm === 'arr') return Array.isArray(v) ? v : [];
		if (norm === 'str') return v || '';
		if (norm === 'obj') return v || {};
		return v;
	}

	function copyMonthFields(src, dst) {
		for (var i = 0; i < MONTH_FIELDS.length; i += 1) {
			var f = MONTH_FIELDS[i];
			dst[f[0]] = pickMonthFieldVal(src, f[0], f[1]);
		}
		return dst;
	}

	function applyMonthSummary(sum) {
		var c = dashState.counts;
		c.monthTrained = sum.monthTrained;
		c.monthLost = sum.monthLost;
		c.monthWaitTrain = sum.monthWaitTrain;
		c.monthCancelTrain = sum.monthCancelTrain;
		c.monthReject = sum.monthReject;
		c.monthInvalidAttend = sum.monthInvalidAttend;
		c.monthArrived = sum.monthArrived;
		c.monthDaily = sum.monthDaily;
		c.monthChartYm = dashState.month;
		c.monthLoadedYm = dashState.month;
		c.monthValidSource = 'detail';
	}

	function nowHms() {
		var d = new Date();
		return isoOf(d) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
	}

	function saveHomeCache() {
		try {
			if (!window.localStorage || typeof window.localStorage.setItem !== 'function') return;
			var user = currentUserName();
			var store = lsJson(HOME_CACHE_KEY, null);
			if (!store || (store.schema !== HOME_CACHE_SCHEMA && store.v !== VERSION) || (store.user || '') !== user) {
				store = { schema: HOME_CACHE_SCHEMA, v: VERSION, user: user, months: {}, days: {} };
			} else {
				store.schema = HOME_CACHE_SCHEMA;
				store.v = VERSION;
			}
			if (!store.months || typeof store.months !== 'object') store.months = {};
			if (!store.days || typeof store.days !== 'object') store.days = {};
			store.updatedAt = dashState.updatedAt;

			var c = dashState.counts || {};
			if (c.totalTrained != null || c.totalLost != null) {
				store.total = { totalTrained: c.totalTrained, totalLost: c.totalLost };
			}
			if (c.dayWaiting != null) {
				store.waiting = {
					date: today(),
					dayWaiting: c.dayWaiting,
					dayWaitingBreakdown: c.dayWaitingBreakdown || '',
				};
			}
			if ((c.monthLoadedYm === dashState.month || c.monthChartYm === dashState.month) && c.monthArrived != null) {
				store.months[dashState.month] = copyMonthFields(c, {});
			}
			if (c.dayInterviewed != null) {
				store.days[dashState.day] = {
					dayInterviewed: c.dayInterviewed,
					dayInterviewedBreakdown: c.dayInterviewedBreakdown || '',
					dayValid: c.dayValid,
					dayValidBreakdown: c.dayValidBreakdown || '',
					dayInvalid: c.dayInvalid,
				};
				// 最多保留最近 7 天日缓存，避免膨胀，同时保证看昨天绝不覆盖今天
				var dayKeys = Object.keys(store.days).sort();
				while (dayKeys.length > 7) {
					delete store.days[dayKeys.shift()];
				}
			}
			lsSet(HOME_CACHE_KEY, JSON.stringify(store));
		} catch (error) { /* ignore */ }
	}

	function loadHomeCache() {
		var data = lsJson(HOME_CACHE_KEY, null);
		if (!data || (data.schema !== HOME_CACHE_SCHEMA && data.v !== VERSION) || (data.user || '') !== currentUserName()) return false;
		try {
			var next = {};
			var hasAny = false;
			if (data.total) {
				if (data.total.totalTrained != null) { next.totalTrained = data.total.totalTrained; hasAny = true; }
				if (data.total.totalLost != null) { next.totalLost = data.total.totalLost; hasAny = true; }
			}
			if (data.waiting && data.waiting.date === today()) {
				next.dayWaiting = data.waiting.dayWaiting;
				next.dayWaitingBreakdown = data.waiting.dayWaitingBreakdown || '';
				hasAny = true;
			}
			var mEntry = data.months && data.months[dashState.month];
			if (mEntry) {
				copyMonthFields(mEntry, next);
				next.monthLoadedYm = dashState.month;
				if (mEntry.monthDaily && Object.keys(mEntry.monthDaily).length > 0) {
					next.monthChartYm = dashState.month;
				}
				hasAny = true;
			}
			var dEntry = data.days && data.days[dashState.day];
			if (dEntry) {
				next.dayInterviewed = dEntry.dayInterviewed;
				next.dayInterviewedBreakdown = dEntry.dayInterviewedBreakdown || '';
				next.dayValid = dEntry.dayValid;
				next.dayValidBreakdown = dEntry.dayValidBreakdown || '';
				next.dayInvalid = dEntry.dayInvalid;
				dashState.dayLoadedIso = dashState.day;
				hasAny = true;
			}
			if (!hasAny) return false;
			dashState.counts = next;
			dashState.updatedAt = data.updatedAt || '';
			dashState.statusText = '已读本地缓存（未联网，点「刷新全部」更新）';
			dashState.statusBad = false;
			return true;
		} catch (error) { return false; }
	}

	function readPrevDaySnapshot(dayIso) {
		if (dashState.dayLoadedIso === dayIso
			&& typeof dashState.counts.dayValid === 'number'
			&& typeof dashState.counts.dayInterviewed === 'number') {
			return { dayValid: dashState.counts.dayValid, dayInterviewed: dashState.counts.dayInterviewed };
		}
		var data = lsJson(HOME_CACHE_KEY, null);
		var entry = data && data.days && data.days[dayIso];
		if (entry && typeof entry.dayValid === 'number' && typeof entry.dayInterviewed === 'number') {
			return { dayValid: entry.dayValid, dayInterviewed: entry.dayInterviewed };
		}
		return null;
	}

	function buildDashboardTasks(ctx, meta) {
		var tasks = [];
		if (ctx.includeTotal) {
			tasks.push({ key: 'totalTrained', group: 'total', kind: 'count', label: '总计 · 已培训', spec: { status: '已培训' } });
			tasks.push({ key: 'totalLost', group: 'total', kind: 'count', label: '总计 · 流失', spec: { status: '流失' } });
		}
		if (ctx.includeDayInterviewed) {
			tasks.push({ key: 'dayInterviewed', group: 'day', kind: 'dayRows', label: '日报 · 已面试', withRows: 'status', spec: { dateFrom: dashState.day, dateTo: dashState.day } });
		}
		if (ctx.includeDayWaiting) {
			tasks.push({ key: 'dayWaiting', group: 'day', kind: 'dayRows', label: '日报 · 等待面试', withRows: 'place', spec: { status: '等待面试', attend: '是' } });
		}
		var trainDt = meta.dateTypeTraining || '培训日期';
		if (ctx.includeMonth) {
			// 日常刷新全走极速 pageSize=1 通道（到面数 + 面试结果通过/不通过 + 已培训/流失），跨月结果读取上次「明细」扫描缓存；
			var cachedMonthCross = ctx.hasIrFast ? readCachedMonthCrossResult(ctx.mr.start) : null;
			if (ctx.hasIrFast) {
				tasks.push({ key: 'monthArrived', group: 'month', kind: 'fastArrived', label: '月报 · 到面数(速查)', spec: { dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
				tasks.push({ key: 'monthPassFast', group: 'month', kind: 'fastPass', label: '月报 · 有效-通过(速查)', spec: { interviewResult: '通过', dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
				tasks.push({ key: 'monthRejectFast', group: 'month', kind: 'fastReject', label: '月报 · 有效-不通过(速查)', spec: { interviewResult: '不通过', dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
				dashState.counts.monthCrossValid = cachedMonthCross ? cachedMonthCross.count : 0;
				dashState.counts.monthCrossNames = cachedMonthCross ? (cachedMonthCross.names || []) : [];
				dashState.counts.monthCrossDates = cachedMonthCross ? (cachedMonthCross.dates || {}) : {};
				ctx.crossResIds = cachedMonthCross ? (cachedMonthCross.ids || []) : [];
				dashState.lastCrossResIds = ctx.crossResIds;
				dashState.lastCrossResNames = dashState.counts.monthCrossNames;
				dashState.lastCrossResDates = dashState.counts.monthCrossDates;
				tasks.push({ key: 'monthTrainTrained', group: 'month', kind: 'count', label: '月报 · 入职-已培训(速查)', spec: { status: '已培训', dateType: trainDt, dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
				tasks.push({ key: 'monthTrainLost', group: 'month', kind: 'count', label: '月报 · 入职-流失(速查)', spec: { status: '流失', dateType: trainDt, dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
			} else {
				tasks.push({ key: 'monthTrainAll', group: 'month', kind: 'trainAll', label: '月报 · 入职与跨月核对(培训日期)', withTrainAll: true, spec: { dateType: trainDt, dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
				tasks.push({ key: 'monthAll', group: 'month', kind: 'monthAll', label: '月报 · 整月到面明细与分社区统计', withMonthAll: true, spec: { dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
			}
			tasks.push({ key: 'monthOffDateJoins', group: 'month', kind: 'offDateJoins', label: '月报 · 非本月培训日异动核对' });
		} else if (ctx.includeMonthDetail) {
			// 「明细」合并跨月核对：与整月到面明细并发拉取，已判定的跨月候选命中本地缓存 0ms 跳过
			tasks.push({ key: 'monthTrainAll', group: 'month', kind: 'trainAll', label: '月报 · 入职与跨月核对(培训日期)', withTrainAll: true, spec: { dateType: trainDt, dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
			tasks.push({ key: 'monthAll', group: 'month', kind: 'monthAll', label: '月报 · 整月明细（有效细分 / 折线图 / 分社区）', withMonthAll: true, spec: { dateFrom: ctx.mr.start, dateTo: ctx.mr.end } });
		}
		return tasks;
	}

	var DASH_TASK_HANDLERS = {
		fastArrived: function (res) {
			dashState.counts.monthArrived = res;
			dashState.counts.monthLoadedYm = dashState.month;
		},
		fastPass: function (res, ctx) {
			ctx.fastPassCount = res;
			dashState.counts.monthLoadedYm = dashState.month;
			if (ctx.fastRejectCount !== null) {
				dashState.counts.monthFastValid = ctx.fastPassCount + ctx.fastRejectCount;
				dashState.counts.monthValidSource = 'fast';
			}
		},
		fastReject: function (res, ctx) {
			ctx.fastRejectCount = res;
			dashState.counts.monthLoadedYm = dashState.month;
			if (ctx.fastPassCount !== null) {
				dashState.counts.monthFastValid = ctx.fastPassCount + ctx.fastRejectCount;
				dashState.counts.monthValidSource = 'fast';
			}
		},
		trainOnly: function (res, ctx) {
			var toSum = summarizeTrainRows(res.rows);
			dashState.counts.monthTrainTrained = toSum.monthTrainTrained;
			dashState.counts.monthTrainLost = toSum.monthTrainLost;
			dashState.counts.monthLoadedYm = dashState.month;
			ctx.trainRows = toSum.trainRows;
			dashState.lastTrainRows = toSum.trainRows;
			dashState.lastTrainYm = dashState.month;
		},
		trainAll: function (res, ctx) {
			var tSum = summarizeTrainRows(res.rows);
			dashState.counts.monthTrainTrained = tSum.monthTrainTrained;
			dashState.counts.monthTrainLost = tSum.monthTrainLost;
			dashState.counts.monthLoadedYm = dashState.month;
			ctx.trainRows = tSum.trainRows;
			dashState.lastTrainRows = tSum.trainRows;
			dashState.lastTrainYm = dashState.month;
			dashState.lastCrossCheckedYm = dashState.month;
			var crossIds = collectCrossMonthCandidateIds(ctx.trainRows, ctx.mr.start);
			if (!crossIds.length) {
				dashState.counts.monthCrossValid = 0;
				dashState.counts.monthCrossNames = [];
				dashState.counts.monthCrossDates = {};
				ctx.crossResIds = [];
				dashState.lastCrossResIds = [];
				dashState.lastCrossResNames = [];
				dashState.lastCrossResDates = {};
				saveCachedMonthCrossResult(ctx.mr.start, 0, [], [], {});
				return;
			}
			return fetchCrossMonthInvalidToValidCount(crossIds, ctx.mr.start, function (cur, total) {
				if (dashState.runId !== ctx.runId) return;
				dashState.statusText = '核对跨月转入职日志 (' + cur + '/' + total + ')…';
				paintDashboard();
			}).then(function (crossRes) {
				if (dashState.runId !== ctx.runId) return;
				dashState.counts.monthCrossValid = crossRes.count;
				ctx.crossResIds = crossRes.ids || [];
				var crossNames = extractCrossMonthNames(ctx.trainRows, ctx.crossResIds);
				var crossDates = crossRes.dates && typeof crossRes.dates === 'object' ? crossRes.dates : {};
				dashState.counts.monthCrossNames = crossNames;
				dashState.counts.monthCrossDates = crossDates;
				dashState.lastCrossResIds = ctx.crossResIds;
				dashState.lastCrossResNames = crossNames;
				dashState.lastCrossResDates = crossDates;
				saveCachedMonthCrossResult(ctx.mr.start, crossRes.count, ctx.crossResIds, crossNames, crossDates);
			});
		},
		monthAll: function (res, ctx) {
			ctx.monthAllRows = res.rows;
			dashState.monthAllRows = res.rows;
			dashState.monthAllYm = dashState.month;
			dashState.monthAllTruncated = Boolean(res.truncated);
			applyMonthSummary(summarizeMonthRows(res.rows, res.count, dashState.month));
			dashState.counts.monthTruncatedNote = res.truncated ? ('超过翻页上限，当前统计前 ' + res.rows.length + ' 条') : '';
		},
		dayRows: function (res, ctx, t) {
			dashState.counts[t.key] = res.count;
			if (t.withRows === 'place') {
				var pText = groupBreakdown(res.rows, shortPlaceName);
				dashState.counts.dayWaitingBreakdown = pText + (res.truncated && pText ? '（前' + res.rows.length + '条）' : '');
			} else if (t.withRows === 'status') {
				var sText = groupBreakdown(res.rows, function (r) { return String(r && r.status_text || '').trim() || '未知状态'; });
				dashState.counts.dayInterviewedBreakdown = sText + (res.truncated && sText ? '（前' + res.rows.length + '条）' : '');
				var dSum = summarizeDayRows(res.rows);
				dashState.counts.dayValid = dSum.dayValid;
				dashState.counts.dayInvalid = dSum.dayInvalid;
				dashState.counts.dayValidBreakdown = dSum.dayValidBreakdown;
				dashState.dayLoadedIso = dashState.day;
				if (String(dashState.day || '').slice(0, 7) === dashState.month) {
					var ddKey = dashState.day.slice(8, 10);
					if (dashState.counts.monthChartYm === dashState.month) {
						var nextDaily = Object.assign({}, dashState.counts.monthDaily || {});
						nextDaily[ddKey] = dSum.dayValid;
						dashState.counts.monthDaily = nextDaily;
					}
				}
				if (!ctx.includeMonth && String(dashState.day || '').slice(0, 7) === dashState.month) {
					if (dashState.counts.monthValidSource !== 'fast'
						&& Array.isArray(dashState.monthAllRows)
						&& dashState.monthAllRows.length > 0
						&& dashState.monthAllYm === dashState.month) {
						var mergedRows = mergeDayRowsIntoMonthRows(dashState.monthAllRows, dashState.day, res.rows);
						dashState.monthAllRows = mergedRows;
						var nextArrived = ctx.prevDaySnap && dashState.counts.monthArrived != null
							? Math.max(0, dashState.counts.monthArrived + (res.count - ctx.prevDaySnap.dayInterviewed))
							: (dashState.counts.monthArrived != null ? dashState.counts.monthArrived : mergedRows.length);
						applyMonthSummary(summarizeMonthRows(mergedRows, nextArrived, dashState.month));
						dashState.counts.monthCommunityRows = summarizeMonthByCommunity(
							mergedRows,
							dashState.lastTrainYm === dashState.month ? (dashState.lastTrainRows || []) : [],
							dashState.lastCrossCheckedYm === dashState.month ? (dashState.lastCrossResIds || []) : []
						);
					} else if (ctx.prevDaySnap) {
						var deltaValid = dSum.dayValid - ctx.prevDaySnap.dayValid;
						var deltaArrived = res.count - ctx.prevDaySnap.dayInterviewed;
						if (typeof dashState.counts.monthFastValid === 'number') {
							dashState.counts.monthFastValid = Math.max(0, dashState.counts.monthFastValid + deltaValid);
						} else if (deltaValid !== 0) {
							var cNow = dashState.counts;
							var detailSum = [cNow.monthTrained, cNow.monthLost, cNow.monthWaitTrain, cNow.monthCancelTrain, cNow.monthReject]
								.every(function (v) { return typeof v === 'number'; })
								? (cNow.monthTrained + cNow.monthLost + cNow.monthWaitTrain + cNow.monthCancelTrain + cNow.monthReject)
								: null;
							if (detailSum !== null) {
								dashState.counts.monthFastValid = Math.max(0, detailSum + deltaValid);
								dashState.counts.monthValidSource = 'fast';
							}
						}
						if (typeof dashState.counts.monthArrived === 'number') {
							dashState.counts.monthArrived = Math.max(0, dashState.counts.monthArrived + deltaArrived);
						}
					}
				}
			}
		},
		count: function (res, ctx, t) {
			dashState.counts[t.key] = res;
			if (t.group === 'month') dashState.counts.monthLoadedYm = dashState.month;
		},
		offDateJoins: function (res) {
			dashState.counts.monthOffDateJoins = Array.isArray(res) ? res : [];
		},
	};

	function loadDashboardData(scope, forceMeta, forceRefresh) {
		var runId = dashState.runId + 1;
		dashState.runId = runId;
		dashState.loading = true;
		dashState.statusBad = false;
		dashState.statusText = '正在同步列表字段…';
		var includeTotal = (scope === 'all' || scope === 'init' || scope === 'total');
		var includeMonth = (scope === 'all' || scope === 'init' || scope === 'month');
		var includeMonthDetail = (scope === 'monthDetail');
		var includeDayInterviewed = (scope === 'all' || scope === 'init' || scope === 'day' || scope === 'dayAll');
		var includeDayWaiting = (scope === 'all' || scope === 'init' || scope === 'dayAll');
		if (includeTotal) {
			dashState.totalLoading = true;
			dashState.counts.totalTrained = null;
			dashState.counts.totalLost = null;
		}
		if (includeMonth || includeMonthDetail) {
			stopChartReplay();
			dashState.monthLoading = includeMonth;
			if (includeMonth) {
				dashState.counts.monthLoadedYm = '';
				dashState.counts.monthTrainTrained = null;
				dashState.counts.monthTrainLost = null;
				dashState.counts.monthFastValid = null;
				dashState.counts.monthCrossValid = null;
				dashState.counts.monthCrossNames = [];
				dashState.counts.monthCrossDates = {};
				dashState.counts.monthOffDateJoins = [];
				dashState.counts.monthInvalidAttend = null;
				dashState.counts.monthArrived = null;
			}
			if (includeMonthDetail || (dashState.counts.monthLoadedYm !== dashState.month && dashState.counts.monthChartYm !== dashState.month)) {
				dashState.monthAllRows = [];
				dashState.monthAllYm = '';
				dashState.monthAllTruncated = false;
				dashState.counts.monthTrained = null;
				dashState.counts.monthLost = null;
				dashState.counts.monthWaitTrain = null;
				dashState.counts.monthCancelTrain = null;
				dashState.counts.monthReject = null;
				dashState.counts.monthInvalidAttend = null;
				dashState.counts.monthDaily = {};
				dashState.counts.monthCommunityRows = [];
				dashState.counts.monthChartYm = '';
				dashState.counts.monthTruncatedNote = '';
			}
			if (includeMonthDetail) {
				dashState.pendingCopyYm = '';
				setDetailBtnState('明细', false);
			}
		}
		if (scope === 'day'
			&& Array.isArray(dashState.monthAllRows)
			&& dashState.monthAllRows.length > 0
			&& !dashState.monthAllTruncated
			&& dashState.monthAllYm === String(dashState.day || '').slice(0, 7)) {
			var dayMatched = [];
			for (var di = 0; di < dashState.monthAllRows.length; di += 1) {
				var dr = dashState.monthAllRows[di];
				if (dr && normalizeLogYmd(dr.interview_date) === dashState.day) dayMatched.push(dr);
			}
			dashState.counts.dayInterviewed = dayMatched.length;
			var dsText = groupBreakdown(dayMatched, function (r) { return String(r && r.status_text || '').trim() || '未知状态'; });
			dashState.counts.dayInterviewedBreakdown = dsText;
			var ddSum = summarizeDayRows(dayMatched);
			dashState.counts.dayValid = ddSum.dayValid;
			dashState.counts.dayInvalid = ddSum.dayInvalid;
			dashState.counts.dayValidBreakdown = ddSum.dayValidBreakdown;
			dashState.dayLoadedIso = dashState.day;
			dashState.loading = false;
			dashState.dayLoading = false;
			dashState.statusText = '就绪（已复用本月明细，0 请求）';
			dashState.statusBad = false;
			saveHomeCache();
			paintDashboard();
			return Promise.resolve();
		}

		var prevDaySnap = (!includeMonth && includeDayInterviewed && dashState.day) ? readPrevDaySnapshot(dashState.day) : null;
		if (includeDayInterviewed) {
			dashState.dayLoading = true;
			dashState.counts.dayInterviewed = null;
			dashState.counts.dayInterviewedBreakdown = '';
			dashState.counts.dayValid = null;
			dashState.counts.dayValidBreakdown = '';
			dashState.counts.dayInvalid = null;
		}
		if (includeDayWaiting) {
			dashState.counts.dayWaiting = null;
			dashState.counts.dayWaitingBreakdown = '';
		}
		paintDashboard();

		return resolveListMeta(Boolean(forceMeta || forceRefresh)).then(function (meta) {
			if (dashState.runId !== runId) return;
			dashState.meta = meta;
			var mr = monthRange(dashState.month);
			var hasIrFast = Boolean(
				meta.interviewResultField
				&& meta.interviewResultValues
				&& meta.interviewResultValues['通过'] != null
				&& meta.interviewResultValues['不通过'] != null
			);
			var knownMonthArrived = includeMonthDetail && typeof dashState.counts.monthArrived === 'number' && dashState.counts.monthArrived > 0
				? dashState.counts.monthArrived
				: 0;
			var ctx = {
				runId: runId,
				mr: mr,
				hasIrFast: hasIrFast,
				includeTotal: includeTotal,
				includeMonth: includeMonth,
				includeMonthDetail: includeMonthDetail,
				includeDayInterviewed: includeDayInterviewed,
				includeDayWaiting: includeDayWaiting,
				prevDaySnap: prevDaySnap,
				trainRows: [],
				monthAllRows: [],
				crossResIds: [],
				fastPassCount: null,
				fastRejectCount: null,
				knownMonthArrived: knownMonthArrived,
			};
			var tasks = buildDashboardTasks(ctx, meta);
			var pendingByGroup = { total: 0, day: 0, month: 0 };
			for (var ti = 0; ti < tasks.length; ti += 1) {
				var grp = tasks[ti].group;
				if (grp && Object.prototype.hasOwnProperty.call(pendingByGroup, grp)) pendingByGroup[grp] += 1;
			}
			var doneTasks = 0;
			if (tasks.length) {
				dashState.statusText = includeMonthDetail
					? '并发拉取本月明细与跨月核对…'
					: ('并发查询中 (0/' + tasks.length + ')…');
				paintDashboard();
			}

			var finishLoad = function (customStatus) {
				resetLoadingFlags();
				dashState.statusText = customStatus || '就绪';
				dashState.statusBad = false;
				dashState.updatedAt = nowHms();
				saveHomeCache();
				paintDashboard();
				return Promise.resolve();
			};

			if (includeMonthDetail) {
				var trainDt = meta.dateTypeTraining || '培训日期';
				var arrivedSpec = { dateFrom: mr.start, dateTo: mr.end };
				var trainTrainedSpec = { status: '已培训', dateType: trainDt, dateFrom: mr.start, dateTo: mr.end };
				var trainLostSpec = { status: '流失', dateType: trainDt, dateFrom: mr.start, dateTo: mr.end };
				var trainAllSpec = { dateType: trainDt, dateFrom: mr.start, dateTo: mr.end };

				dashState.statusText = '正在核对本月明细指纹…';
				paintDashboard();

				var probePromises = [
					queryListPage(meta, arrivedSpec, 1, 1),
					queryListPage(meta, trainTrainedSpec, 1, 1),
					queryListPage(meta, trainLostSpec, 1, 1),
					hasIrFast ? queryListCount(meta, { interviewResult: '通过', dateFrom: mr.start, dateTo: mr.end }) : Promise.resolve(null),
					hasIrFast ? queryListCount(meta, { interviewResult: '不通过', dateFrom: mr.start, dateTo: mr.end }) : Promise.resolve(null),
					fetchMonthOffDateJoinEvents(meta, dashState.month).catch(function () { return null; }),
				];

				return Promise.all(probePromises).then(function (probes) {
					if (dashState.runId !== runId) return;
					var pArr = probes[0] || { count: 0, rows: [] };
					var pTt = probes[1] || { count: 0, rows: [] };
					var pTl = probes[2] || { count: 0, rows: [] };
					var pPass = probes[3];
					var pRej = probes[4];
					if (Array.isArray(probes[5])) {
						dashState.counts.monthOffDateJoins = probes[5];
					}

					var arrivedCount = Number(pArr.count || 0);
					var trainTrainedCount = Number(pTt.count || 0);
					var trainLostCount = Number(pTl.count || 0);
					dashState.counts.monthArrived = arrivedCount;
					dashState.counts.monthTrainTrained = trainTrainedCount;
					dashState.counts.monthTrainLost = trainLostCount;
					if (hasIrFast && pPass != null && pRej != null) {
						dashState.counts.monthFastValid = Number(pPass) + Number(pRej);
						dashState.counts.monthValidSource = 'fast';
					}

					var fp = buildDetailFingerprint({
						arrivedCount: arrivedCount,
						arrivedHead: pArr.rows && pArr.rows[0],
						passCount: pPass,
						rejectCount: pRej,
						trainTrainedCount: trainTrainedCount,
						trainTrainedHead: pTt.rows && pTt.rows[0],
						trainLostCount: trainLostCount,
						trainLostHead: pTl.rows && pTl.rows[0],
					});

					var applyDetailResults = function (arrRes, trainRes, fromSnap) {
						if (dashState.runId !== runId) return;
						DASH_TASK_HANDLERS.monthAll(arrRes, ctx);
						return Promise.resolve(DASH_TASK_HANDLERS.trainAll(trainRes, ctx)).then(function () {
							if (dashState.runId !== runId) return;
							if (!fromSnap) {
								writeDetailSnapshot(dashState.month, {
									fp: fp,
									arrivedCount: arrRes.count,
									truncated: Boolean(arrRes.truncated),
									monthAllRows: ctx.monthAllRows,
									trainRows: ctx.trainRows,
								});
							}
							var srcRowsForComm = ctx.monthAllRows.length ? ctx.monthAllRows : (dashState.monthAllRows || []);
							if (srcRowsForComm.length || ctx.trainRows.length) {
								dashState.counts.monthCommunityRows = summarizeMonthByCommunity(srcRowsForComm, ctx.trainRows, ctx.crossResIds);
							}
							var cRows = Array.isArray(dashState.counts.monthCommunityRows) ? dashState.counts.monthCommunityRows : [];
							if (cRows.length) {
								var tsv = formatMonthCommunityTsv(cRows);
								if (copyTextFallback(tsv)) {
									dashState.pendingCopyYm = '';
									finishLoad(fromSnap ? '就绪（明细缓存命中，已自动复制分社区月报）' : '就绪（已自动复制分社区月报）');
									setDetailBtnState('已复制 ✓', true);
									toast('已复制 ' + cRows.length + ' 个社区的月报明细（可直接粘贴到 Excel / 腾讯表格）');
									return;
								}
								dashState.pendingCopyYm = dashState.month;
								finishLoad('明细已就绪（耗时较长浏览器限制自动写剪贴板，点「点此复制」即可复制）');
								setDetailBtnState('点此复制', false);
								return;
							}
							dashState.pendingCopyYm = '';
							finishLoad(fromSnap ? '就绪（明细缓存命中，本月暂无社区记录）' : '就绪（本月暂无社区记录）');
							setDetailBtnState('明细', false);
						});
					};

					var snap = !forceRefresh ? readDetailSnapshot(dashState.month) : null;
					if (snap && snap.fp === fp) {
						return applyDetailResults(
							{ count: snap.arrivedCount, rows: snap.monthAllRows, truncated: Boolean(snap.truncated) },
							{ count: snap.trainRows.length, rows: snap.trainRows },
							true
						);
					}

					var trainCount = trainTrainedCount + trainLostCount;
					var trainSpec = trainAllSpec;
					if (trainTrainedCount > 0 && trainLostCount === 0) trainSpec = trainTrainedSpec;
					else if (trainLostCount > 0 && trainTrainedCount === 0) trainSpec = trainLostSpec;

					var plan = planDetailFetchPagination(arrivedCount, trainCount, LIST_DATA_MAX_CONCURRENCY, 30);
					var totalPlannedPages = plan.arrived.pages + plan.train.pages;
					dashState.statusText = totalPlannedPages > 0
						? ('6 通道并发拉取本月明细（共 ' + totalPlannedPages + ' 页）与跨月核对…')
						: '本月暂无到面与培训记录';
					paintDashboard();

					var onArrivedPage = function (accRows, totalCount, donePages, totalPages) {
						if (dashState.runId !== runId) return;
						var pSum = summarizeMonthRows(accRows, arrivedCount > 0 ? arrivedCount : totalCount, dashState.month);
						dashState.counts.monthDaily = pSum.monthDaily;
						dashState.counts.monthChartYm = dashState.month;
						dashState.statusText = '并发拉取整月明细（已完成 ' + donePages + '/' + totalPages + ' 页，已取 ' + accRows.length + '/' + totalCount + ' 条）…';
						paintDashboard();
					};

					var arrReq = plan.arrived.pages > 0
						? queryListRows(meta, arrivedSpec, { pageSize: plan.arrived.pageSize, knownCount: arrivedCount, onPage: onArrivedPage })
						: Promise.resolve({ count: 0, rows: [], truncated: false });
					var trainReq = plan.train.pages > 0
						? queryListRows(meta, trainSpec, { pageSize: plan.train.pageSize, knownCount: trainCount })
						: Promise.resolve({ count: 0, rows: [], truncated: false });

					return Promise.all([arrReq, trainReq]).then(function (pair) {
						return applyDetailResults(pair[0], pair[1], false);
					});
				});
			}

			var runOneTask = function (t) {
				var onPageProgress = t.withMonthAll ? function (accRows, totalCount, donePages, totalPages) {
					if (dashState.runId !== runId) return;
					var pSum = summarizeMonthRows(accRows, dashState.counts.monthArrived != null ? dashState.counts.monthArrived : totalCount, dashState.month);
					dashState.counts.monthDaily = pSum.monthDaily;
					dashState.counts.monthChartYm = dashState.month;
					dashState.statusText = '并发拉取整月明细（已完成 ' + donePages + '/' + totalPages + ' 页，已取 ' + accRows.length + '/' + totalCount + ' 条）…';
					paintDashboard();
				} : null;
				var req = t.kind === 'offDateJoins'
					? fetchMonthOffDateJoinEvents(meta, dashState.month).catch(function () { return []; })
					: (t.withRows
						? queryListRows(meta, t.spec, { pageSize: 20 })
						: ((t.withTrainAll || t.withTrainOnly)
							? queryListRows(meta, t.spec, { pageSize: 30 })
							: (t.withMonthAll
								? queryListRows(meta, t.spec, { pageSize: 30, knownCount: ctx.knownMonthArrived, onPage: onPageProgress })
								: queryListCount(meta, t.spec))));
				return req.then(function (res) {
					if (dashState.runId !== runId) return;
					var handler = DASH_TASK_HANDLERS[t.kind] || DASH_TASK_HANDLERS.count;
					return Promise.resolve(handler(res, ctx, t)).then(function () {
						if (dashState.runId !== runId) return;
						doneTasks += 1;
						if (t.group && Object.prototype.hasOwnProperty.call(pendingByGroup, t.group)) {
							pendingByGroup[t.group] -= 1;
							if (pendingByGroup[t.group] <= 0) {
								if (t.group === 'total') dashState.totalLoading = false;
								else if (t.group === 'day') dashState.dayLoading = false;
								else if (t.group === 'month') dashState.monthLoading = false;
							}
						}
						if (doneTasks < tasks.length) {
							dashState.statusText = '并发查询中 (' + doneTasks + '/' + tasks.length + ')…';
						}
						paintDashboard();
					});
				});
			};

			return Promise.all(tasks.map(runOneTask)).then(function () {
				if (dashState.runId !== runId) return;
				if (!includeMonth && !includeMonthDetail) return finishLoad();
				if (ctx.monthAllRows.length > 0 || !hasIrFast || includeMonthDetail) {
					var srcRowsForComm = ctx.monthAllRows.length ? ctx.monthAllRows : (dashState.monthAllRows || []);
					if (srcRowsForComm.length || ctx.trainRows.length) {
						dashState.counts.monthCommunityRows = summarizeMonthByCommunity(srcRowsForComm, ctx.trainRows, ctx.crossResIds);
					}
				}
				return finishLoad();
			});
		}).catch(function (err) {
			if (dashState.runId !== runId) return;
			resetLoadingFlags();
			dashState.statusText = '查询失败：' + (err && err.message ? err.message : String(err));
			dashState.statusBad = true;
			paintDashboard();
		});
	}

	function readHomeChartLabels() {
		return lsGet(HOME_CHART_LABELS_KEY, null) === '1';
	}

	function saveHomeChartLabels(show) {
		lsSet(HOME_CHART_LABELS_KEY, show ? '1' : '0');
		return !!show;
	}

	function renderDashboard(pane, opts) {
		if (!pane) return;
		stopChartReplay();
		var splitList = Boolean(opts && opts.splitList);
		dashState.splitList = splitList;
		dashState.activeOffDateFilter = false;
		ensureHomeStyles();
		dashState.showChartLabels = readHomeChartLabels();
		var user = currentUserName();
		var mr = monthRange(dashState.month);
		var h = function (tag, props, kids) {
			var node = document.createElement(tag);
			var p = props || {};
			Object.keys(p).forEach(function (k) {
				if (k === 'className') node.className = p[k];
				else if (k === 'text') node.textContent = p[k];
				else if (k === 'css') node.style.cssText = p[k];
				else if (k === 'id') node.id = p[k];
				else if (k === 'type') node.type = p[k];
				else if (k === 'value') node.value = p[k];
				else if (node.setAttribute) node.setAttribute(k, p[k]);
			});
			(kids || []).forEach(function (kid) { if (kid) node.appendChild(kid); });
			return node;
		};
		var cardAttrs = function (extraCls, cardKey) {
			var cls = 'dsh-card' + (extraCls ? (' ' + extraCls) : '');
			var attrs = { className: cls };
			if (splitList && cardKey) {
				attrs['data-dsh-card'] = cardKey;
				attrs.title = '点击在右侧列表查看对应条目（按修改时间倒序）';
			}
			return attrs;
		};
		var mkCard = function (extraCls, label, valId, footText, footId, cardKey) {
			return h('div', cardAttrs(extraCls, cardKey), [
				h('div', { className: 'dsh-card-label', text: label }),
				h('div', { className: 'dsh-card-val', id: valId, text: '—' }),
				h('div', { className: 'dsh-card-foot', id: footId || '', text: footText }),
			]);
		};

		while (pane.firstChild) pane.removeChild(pane.firstChild);
		pane.innerHTML = '';

		var refTotalBtn = h('button', { type: 'button', id: 'dsh-hm-refresh-total', className: 'dsh-btn', text: '刷新入职' });
		var refMonthBtn = h('button', { type: 'button', id: 'dsh-hm-refresh-month', className: 'dsh-btn', text: '刷新月报' });
		var refDayBtn = h('button', { type: 'button', id: 'dsh-hm-refresh-day', className: 'dsh-btn', text: '刷新日报' });
		var refBtn = h('button', { type: 'button', id: 'dsh-hm-refresh', className: 'dsh-btn primary', text: '刷新全部' });
		dashState.post = readHomePost();
		var postSelect = h('select', { id: 'dsh-hm-post-select', className: 'dsh-input', title: '自动填表时默认选择的面试岗位（选“不选择”则留空不填）' });
		postSelect.appendChild(h('option', { value: '', text: '不选择' }));
		for (var pi = 0; pi < POST_OPTIONS.length; pi += 1) {
			postSelect.appendChild(h('option', { value: POST_OPTIONS[pi], text: POST_OPTIONS[pi] }));
		}
		postSelect.value = dashState.post;
		var goalInput = h('input', { type: 'number', id: 'dsh-hm-goal-input', className: 'dsh-input', min: '1', step: '1', css: 'width:68px', value: String(dashState.goal) });
		var monthInput = h('input', { type: 'month', id: 'dsh-hm-month-input', className: 'dsh-input', css: 'width:118px', value: dashState.month });
		var supportsNativeMonth = monthInput.type === 'month';
		var monthBtn = null;
		var monthPop = null;
		var monthControl = monthInput;
		if (!supportsNativeMonth) {
			monthInput.style.cssText = 'width:94px;padding-right:24px;box-sizing:border-box;cursor:pointer';
			monthBtn = h('button', { type: 'button', id: 'dsh-hm-month-btn', className: 'dsh-month-btn', title: '选择月份' });
			monthBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="11" rx="2"/><line x1="2" y1="6.5" x2="14" y2="6.5"/><line x1="5.5" y1="1.5" x2="5.5" y2="4"/><line x1="10.5" y1="1.5" x2="10.5" y2="4"/></svg>';
			monthPop = h('div', { id: 'dsh-hm-month-pop', className: 'dsh-month-pop' });
			monthPop.style.display = 'none';
			monthControl = h('span', { id: 'dsh-hm-month-wrap', className: 'dsh-month-wrap' }, [monthInput, monthBtn, monthPop]);
		}
		var monthDetailBtn = h('button', {
			type: 'button',
			className: 'dsh-btn dsh-btn-sm accent',
			id: 'dsh-hm-month-detail',
			title: '拉取整月明细与跨月核对，补全 5 项有效公式与折线图，并自动复制分社区月报（可直接粘贴到 Excel / 腾讯表格，含总计行；二次点击秒读缓存并复制，按住 Shift 点击强制重拉）',
			text: '明细',
		});
		var autoCopyOn = readHomeAutoCopy();
		var autoCopyBtn = h('button', {
			type: 'button',
			id: 'dsh-hm-auto-copy',
			className: 'dsh-auto-switch' + (autoCopyOn ? ' is-on' : ''),
			title: '新增条目后自动复制',
			'aria-pressed': autoCopyOn ? 'true' : 'false',
		}, [
			h('span', { className: 'dsh-auto-switch-dot' }),
			h('span', { text: 'AUTO' }),
		]);
		var dayTodayBtn = h('button', { type: 'button', className: 'dsh-btn', id: 'dsh-hm-day-today', text: '今天' });
		var dayYestBtn = h('button', { type: 'button', className: 'dsh-btn', id: 'dsh-hm-day-yest', text: '昨天' });
		var dayBeforeBtn = h('button', { type: 'button', className: 'dsh-btn', id: 'dsh-hm-day-before', text: '前天' });
		var dayInput = h('input', { type: 'date', id: 'dsh-hm-day-input', className: 'dsh-input', value: dashState.day });

		var chartReplayBtn = h('button', {
			type: 'button',
			id: 'dsh-hm-chart-replay',
			className: 'dsh-btn dsh-btn-sm',
			title: '间隔 500ms 依次演示本月每一天的折线绘制轨迹',
			text: '历史轨迹',
		});
		var chartNumBtn = h('button', {
			type: 'button',
			id: 'dsh-hm-chart-toggle-nums',
			className: 'dsh-btn dsh-btn-sm' + (dashState.showChartLabels ? ' is-active' : ''),
			text: dashState.showChartLabels ? '隐藏数字' : '显示数字',
		});
		var splitEnabled = splitList ? readHomeSplit() : false;
		var splitToggleBtn = splitList ? h('button', {
			type: 'button',
			id: 'dsh-hm-split-toggle',
			className: 'dsh-btn dsh-btn-sm',
			text: splitEnabled ? '取消分屏' : '显示分屏',
		}) : null;
		var qfHost = splitList ? h('div', { id: 'dsh-hm-quickfill-host' }) : null;
		var root = h('div', { id: 'dsh-home-root', className: dashState.showChartLabels ? '' : 'dsh-hide-nums' }, [
			h('div', { className: 'dsh-hd' }, [
				h('div', { className: 'dsh-hd-left' }, [
					h('div', { className: 'dsh-title', text: '外宣邀约 · 数据主页' }),
					splitToggleBtn,
					user ? h('span', { id: 'dsh-hm-user-badge', className: 'dsh-badge', text: '账号：' + user }) : null,
					h('span', { id: 'dsh-hm-status', className: 'dsh-status', text: '准备就绪' }),
				]),
				h('div', { className: 'dsh-actions' }, [refBtn]),
			]),
			h('div', { className: 'dsh-sec' }, [
				h('div', { className: 'dsh-sec-hd' }, [
					h('div', { className: 'dsh-sec-title' }, [
						h('span', { text: '总计' }),
						h('span', { className: 'dsh-sec-sub', text: '全时段状态筛选' }),
					]),
					h('div', { className: 'dsh-ctrl' }, [refDayBtn, refMonthBtn, refTotalBtn]),
				]),
				h('div', { className: 'dsh-grid-3' }, [
					mkCard('', '已培训', 'dsh-hm-total-trained', '状态 = 已培训', '', 'total-trained'),
					mkCard('', '流失', 'dsh-hm-total-lost', '状态 = 流失', '', 'total-lost'),
					mkCard('green', '总入职', 'dsh-hm-total-joined', '已培训 + 流失', '', 'total-joined'),
				]),
			]),
			h('div', { className: 'dsh-sec' }, [
				h('div', { className: 'dsh-sec-hd' }, [
					h('div', { className: 'dsh-sec-title' }, [
						h('span', { text: '月报' }),
						monthDetailBtn,
						h('span', { className: 'dsh-sec-sub', id: 'dsh-hm-month-range', text: mr.shortStart + ' ~ ' + mr.shortEnd }),
						h('span', { id: 'dsh-hm-month-status', className: 'dsh-sec-hint', text: '' }),
					]),
					h('div', { className: 'dsh-ctrl' }, [
						!splitList ? h('span', { css: 'font-size:12px;color:#6b7280', title: '打开「新增」表单时自动预填的面试岗位，不影响月报统计范围', text: '默认岗位：' }) : null,
						!splitList ? postSelect : null,
						h('span', { css: 'font-size:12px;color:#6b7280', text: '目标：' }),
						goalInput,
						h('span', { css: 'font-size:12px;color:#6b7280', text: '面试月份：' }),
						monthControl,
					]),
				]),
				h('div', { className: 'dsh-grid-month' }, [
					h('div', cardAttrs('green', 'month-joined'), [
						h('div', { className: 'dsh-rate-art green' }, [
							h('span', { className: 'dsh-rate-art-lbl', text: '入职率' }),
							h('span', { className: 'dsh-rate-art-val', id: 'dsh-hm-month-join-rate', text: '—' }),
						]),
						h('div', { className: 'dsh-card-label', text: '入职' }),
						h('div', { className: 'dsh-card-val-row dsh-month-joined-row' }, [
							h('div', { className: 'dsh-card-val', id: 'dsh-hm-month-joined', text: '—' }),
							h('div', { className: 'dsh-offdate-pills', id: 'dsh-hm-month-offdate-pills' }),
						]),
						h('div', { className: 'dsh-card-foot', id: 'dsh-hm-month-joined-sub', text: '培训日期：已培训 + 流失' }),
					]),
					h('div', cardAttrs('accent', 'month-valid'), [
						h('div', { className: 'dsh-rate-art accent' }, [
							h('span', { className: 'dsh-rate-art-lbl', text: '有效率' }),
							h('span', { className: 'dsh-rate-art-val', id: 'dsh-hm-month-valid-rate', text: '—' }),
						]),
						h('div', { className: 'dsh-card-label', text: '有效' }),
						h('div', { className: 'dsh-card-val-row' }, [
							h('div', { className: 'dsh-card-val', id: 'dsh-hm-month-valid', text: '—' }),
							h('div', { className: 'dsh-formula', id: 'dsh-hm-month-valid-formula', text: '' }),
						]),
						h('div', { className: 'dsh-card-foot', id: 'dsh-hm-month-valid-sub', text: '已培训 + 流失 + 等待培训 + 取消培训 + 面试拒绝' }),
					]),
					mkCard('', '到面数', 'dsh-hm-month-arrived', '有效 + 无效', 'dsh-hm-month-arrived-sub', 'month-arrived'),
				]),
			]),
			h('div', { className: 'dsh-sec' }, [
				h('div', { className: 'dsh-sec-hd' }, [
					h('div', { className: 'dsh-sec-title' }, [
						h('span', { text: '日报' }),
						h('span', { className: 'dsh-sec-sub', text: '可切换日期查看其他天数据' }),
						h('span', { id: 'dsh-hm-day-status', className: 'dsh-sec-hint', text: '' }),
					]),
					h('div', { className: 'dsh-ctrl' }, [autoCopyBtn, h('div', { className: 'dsh-seg' }, [dayTodayBtn, dayYestBtn, dayBeforeBtn]), dayInput]),
				]),
				h('div', { className: 'dsh-grid-4' }, [
					h('div', cardAttrs('', 'day-waiting'), [
						h('div', { className: 'dsh-card-label', text: '等待面试' }),
						h('div', { className: 'dsh-card-val', id: 'dsh-hm-day-waiting', text: '—' }),
						h('div', { className: 'dsh-card-foot', text: '状态 = 等待面试 且 是否到面 = 是' }),
						h('div', { className: 'dsh-card-foot', id: 'dsh-hm-day-waiting-breakdown', text: '地点分布：—' }),
					]),
					h('div', cardAttrs('purple', 'day-interviewed'), [
						h('div', { className: 'dsh-card-label', text: '已面试' }),
						h('div', { className: 'dsh-card-val', id: 'dsh-hm-day-interviewed', text: '—' }),
						h('div', { className: 'dsh-card-foot', id: 'dsh-hm-day-interviewed-sub', text: '日期筛选 = 面试日期 = ' + dashState.day }),
						h('div', { className: 'dsh-card-foot', id: 'dsh-hm-day-interviewed-breakdown', text: '状态分布：—' }),
					]),
					mkCard('accent', '有效', 'dsh-hm-day-valid', '已培训 / 流失 / 等待培训 / 取消培训 / 面试拒绝', 'dsh-hm-day-valid-sub', 'day-valid'),
					mkCard('red', '无效', 'dsh-hm-day-invalid', '状态 = 无效到面', 'dsh-hm-day-invalid-sub', 'day-invalid'),
				]),
			]),
			qfHost,
			h('div', { id: 'dsh-hm-chart-wrap', className: 'dsh-chart-area' }, [
				h('div', { className: 'dsh-chart-keys' }, [
					h('span', { className: 'dsh-chart-key--effect', text: '累计有效' }),
					h('span', { className: 'dsh-chart-key--daily', text: '每天有效' }),
					h('span', { id: 'dsh-hm-chart-target-key', className: 'dsh-chart-key--target', text: '日均两人' }),
					chartReplayBtn,
					chartNumBtn,
				]),
				h('div', { id: 'dsh-hm-chart-canvas', className: 'dsh-chart-canvas' }),
			]),
		]);
		if (splitList) {
			var splitRatio = readHomeSplitRatio();
			var splitIframe = h('iframe', splitEnabled
				? { id: 'dsh-home-split-iframe', src: LIST_PAGE_PATH + '?dsh_split=1' }
				: { id: 'dsh-home-split-iframe', 'data-src': LIST_PAGE_PATH + '?dsh_split=1' });
			var splitLeft = h('div', { id: 'dsh-home-split-left', className: 'dsh-home-split-left', css: 'flex:0 0 ' + splitRatio + '%' }, [root]);
			var splitResizer = h('div', {
				id: 'dsh-home-split-resizer',
				className: 'dsh-home-split-resizer',
				title: '左右拖拽调节宽度（双击恢复 50%）',
			});
			var splitRight = h('div', { id: 'dsh-home-split-right', className: 'dsh-home-split-right' }, [splitIframe]);
			var splitWrap = h('div', { id: 'dsh-home-split', className: 'dsh-home-split' + (splitEnabled ? '' : ' is-single') }, [
				splitLeft,
				splitResizer,
				splitRight,
			]);
			pane.appendChild(splitWrap);
			if (qfHost && typeof mountQuickFillSection === 'function') {
				mountQuickFillSection(qfHost);
			}
			var applySplitRatio = function (pct) {
				splitRatio = Math.round(Math.min(75, Math.max(28, Number(pct) || 50)) * 10) / 10;
				if (splitLeft.style) splitLeft.style.flex = '0 0 ' + splitRatio + '%';
			};
			splitResizer.addEventListener('mousedown', function (ev) {
				if (!splitEnabled || (ev && ev.button && ev.button !== 0)) return;
				if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
				var rect = typeof splitWrap.getBoundingClientRect === 'function' ? splitWrap.getBoundingClientRect() : null;
				if (!rect || !rect.width) return;
				setClassFlag(splitWrap, 'is-resizing', true);
				var rafId = 0;
				var onMove = function (moveEv) {
					var x = moveEv && typeof moveEv.clientX === 'number' ? moveEv.clientX : rect.left + rect.width * 0.5;
					applySplitRatio(((x - rect.left) / rect.width) * 100);
					if (!rafId && typeof window.requestAnimationFrame === 'function') {
						rafId = window.requestAnimationFrame(function () {
							rafId = 0;
							drawDashboardChart();
						});
					}
				};
				var onUp = function () {
					window.removeEventListener('mousemove', onMove);
					window.removeEventListener('mouseup', onUp);
					if (rafId && typeof window.cancelAnimationFrame === 'function') {
						window.cancelAnimationFrame(rafId);
						rafId = 0;
					}
					setClassFlag(splitWrap, 'is-resizing', false);
					saveHomeSplitRatio(splitRatio);
					drawDashboardChart();
				};
				window.addEventListener('mousemove', onMove);
				window.addEventListener('mouseup', onUp);
			});
			splitResizer.addEventListener('dblclick', function () {
				if (!splitEnabled) return;
				applySplitRatio(saveHomeSplitRatio(50));
				drawDashboardChart();
			});
			if (splitToggleBtn) {
				splitToggleBtn.addEventListener('click', function () {
					splitEnabled = saveHomeSplit(!splitEnabled);
					splitToggleBtn.textContent = splitEnabled ? '取消分屏' : '显示分屏';
					setClassFlag(splitWrap, 'is-single', !splitEnabled);
					if (splitEnabled && !splitIframe.getAttribute('src')) {
						splitIframe.setAttribute('src', splitIframe.getAttribute('data-src') || (LIST_PAGE_PATH + '?dsh_split=1'));
					}
					window.setTimeout(drawDashboardChart, 60);
				});
			}

			var splitIframeReady = false;
			var pendingCardPayload = null;
			var setActiveCardUi = function (cardKey) {
				dashState.activeOffDateFilter = cardKey === 'month-offdate-joined';
				if (!root || !root.querySelectorAll) return;
				var cards = root.querySelectorAll('.dsh-card[data-dsh-card]');
				for (var ci = 0; ci < cards.length; ci += 1) {
					var k = String(cards[ci].getAttribute('data-dsh-card') || '');
					setClassFlag(cards[ci], 'is-card-active', Boolean(cardKey && k === cardKey));
				}
				var pills = root.querySelectorAll('.dsh-offdate-pill[data-dsh-offdate-pill]');
				for (var pi = 0; pi < pills.length; pi += 1) {
					setClassFlag(pills[pi], 'is-pill-active', dashState.activeOffDateFilter);
				}
			};
			var postCardFilterToSplit = function (payload) {
				if (!payload) return;
				if (!splitIframeReady || !splitIframe.contentWindow) {
					pendingCardPayload = payload;
					return;
				}
				try {
					splitIframe.contentWindow.postMessage(payload, window.location.origin);
				} catch (e) {
					pendingCardPayload = payload;
				}
			};
			if (window.__dshSplitMsgHandler) {
				window.removeEventListener('message', window.__dshSplitMsgHandler);
			}
			window.__dshSplitMsgHandler = function (ev) {
				if (!ev || ev.origin !== window.location.origin) return;
				if (splitIframe.contentWindow && ev.source !== splitIframe.contentWindow) return;
				var data = ev.data;
				if (!data || typeof data !== 'object') return;
				if (data.type === 'dsh-split-list-ready') {
					splitIframeReady = true;
					if (pendingCardPayload) {
						var queued = pendingCardPayload;
						pendingCardPayload = null;
						postCardFilterToSplit(queued);
					}
				} else if (data.type === 'dsh-split-list-card-cleared') {
					setActiveCardUi('');
				}
			};
			window.addEventListener('message', window.__dshSplitMsgHandler);

			root.addEventListener('click', function (ev) {
				var node = ev && ev.target ? ev.target : null;
				var pillEl = null;
				var cardEl = null;
				while (node && node !== root) {
					if (!pillEl && node.getAttribute && node.getAttribute('data-dsh-offdate-pill')) {
						pillEl = node;
						break;
					}
					if (node.getAttribute && node.getAttribute('data-dsh-card')) {
						cardEl = node;
						break;
					}
					node = node.parentElement || node.parentNode;
				}
				var ensureSplitOpen = function () {
					if (!splitEnabled) {
						splitEnabled = saveHomeSplit(true);
						if (splitToggleBtn) splitToggleBtn.textContent = '取消分屏';
						setClassFlag(splitWrap, 'is-single', false);
						if (!splitIframe.getAttribute('src')) {
							splitIframeReady = false;
							splitIframe.setAttribute('src', splitIframe.getAttribute('data-src') || (LIST_PAGE_PATH + '?dsh_split=1'));
						}
						window.setTimeout(drawDashboardChart, 60);
					}
				};
				if (pillEl) {
					var offList = Array.isArray(dashState.counts.monthOffDateJoins) ? dashState.counts.monthOffDateJoins : [];
					var offIds = [];
					for (var oi = 0; oi < offList.length; oi += 1) {
						if (offList[oi] && offList[oi].id) offIds.push(offList[oi].id);
					}
					var offSpec = buildOffDateJoinFilterSpec(offIds);
					if (!offSpec) return;
					ensureSplitOpen();
					setActiveCardUi(offSpec.cardKey);
					postCardFilterToSplit({
						type: 'dsh-dash-card-filter',
						cardKey: offSpec.cardKey,
						fields: offSpec.fields,
						extraSql: offSpec.extraSql,
					});
					return;
				}
				if (!cardEl) return;
				var cardKey = String(cardEl.getAttribute('data-dsh-card') || '').trim();
				if (!cardKey) return;
				var spec = buildDashboardCardFilterSpec(cardKey, { month: dashState.month, day: dashState.day });
				if (!spec) return;
				ensureSplitOpen();
				setActiveCardUi(cardKey);
				postCardFilterToSplit({
					type: 'dsh-dash-card-filter',
					cardKey: spec.cardKey,
					fields: spec.fields,
					extraSql: spec.extraSql,
				});
			});
		} else {
			pane.appendChild(root);
		}

		monthDetailBtn.addEventListener('click', function (e) {
			var shift = Boolean(e && e.shiftKey);
			if (!shift && dashState.pendingCopyYm === dashState.month) {
				var readyRows = dashState.counts && Array.isArray(dashState.counts.monthCommunityRows)
					? dashState.counts.monthCommunityRows
					: [];
				if (readyRows.length && copyTextFallback(formatMonthCommunityTsv(readyRows))) {
					dashState.pendingCopyYm = '';
					dashState.statusText = '就绪（已复制分社区月报）';
					dashState.statusBad = false;
					paintDashboard();
					setDetailBtnState('已复制 ✓', true);
					toast('已复制 ' + readyRows.length + ' 个社区的月报明细（可直接粘贴到 Excel / 腾讯表格）');
					return;
				}
			}
			loadDashboardData('monthDetail', false, shift);
		});

		chartReplayBtn.addEventListener('click', function () {
			if (dashState.chartReplayTimer) {
				stopChartReplay();
				drawDashboardChart();
				return;
			}
			var model = buildMonthChartModel(dashState.counts.monthDaily || {}, dashState.month, today(), dashState.goal);
			var totalPts = model.cumulativePoints ? model.cumulativePoints.length : 0;
			if (dashState.counts.monthChartYm !== dashState.month || !model.hasData || totalPts <= 0) {
				toast('暂无本月折线图数据，请先点「明细」拉取', true);
				return;
			}
			dashState.chartReplayDay = 1;
			chartReplayBtn.className = 'dsh-btn dsh-btn-sm is-active';
			chartReplayBtn.textContent = '停止轨迹 (1/' + totalPts + ')';
			drawDashboardChart(1);
			if (totalPts <= 1) {
				window.setTimeout(function () { stopChartReplay(); }, 500);
				return;
			}
			dashState.chartReplayTimer = window.setInterval(function () {
				dashState.chartReplayDay += 1;
				if (dashState.chartReplayDay >= totalPts) {
					stopChartReplay();
					drawDashboardChart();
					return;
				}
				chartReplayBtn.textContent = '停止轨迹 (' + dashState.chartReplayDay + '/' + totalPts + ')';
				drawDashboardChart(dashState.chartReplayDay);
			}, 500);
		});

		autoCopyBtn.addEventListener('click', function () {
			var next = saveHomeAutoCopy(!readHomeAutoCopy());
			autoCopyBtn.className = 'dsh-auto-switch' + (next ? ' is-on' : '');
			autoCopyBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
		});

		chartNumBtn.addEventListener('click', function () {
			dashState.showChartLabels = saveHomeChartLabels(!dashState.showChartLabels);
			chartNumBtn.className = 'dsh-btn dsh-btn-sm' + (dashState.showChartLabels ? ' is-active' : '');
			chartNumBtn.textContent = dashState.showChartLabels ? '隐藏数字' : '显示数字';
			setClassFlag(root, 'dsh-hide-nums', !dashState.showChartLabels);
			drawDashboardChart();
		});

		postSelect.addEventListener('change', function () {
			dashState.post = saveHomePost(postSelect.value);
			postSelect.value = dashState.post;
		});

		var applyGoal = function () {
			dashState.goal = saveHomeGoal(goalInput.value);
			drawDashboardChart();
		};
		goalInput.addEventListener('input', applyGoal);
		goalInput.addEventListener('change', function () {
			applyGoal();
			goalInput.value = String(dashState.goal);
		});

		var applyMonth = function (rawVal) {
			var v = String(rawVal || '').trim();
			if (!/^\d{4}-\d{2}$/.test(v)) return;
			if (v === dashState.month) return;
			dashState.month = v;
			dashState.pendingCopyYm = '';
			setDetailBtnState('明细', false);
			if (v < today().slice(0, 7) && loadHomeCache() && dashState.counts.monthLoadedYm === v) {
				dashState.statusText = '已读历史月份本地缓存（0 请求）';
				dashState.statusBad = false;
				paintDashboard();
				return;
			}
			loadDashboardData('month', false);
		};

		monthInput.addEventListener('change', function () {
			applyMonth(monthInput.value);
		});
		if (!supportsNativeMonth && monthBtn && monthPop) {
			var popYear = Number(String(dashState.month || '').slice(0, 4)) || new Date().getFullYear();
			var paintMonthPop = function () {
				monthPop.innerHTML = '';
				var prevBtn = h('button', { type: 'button', className: 'dsh-month-pop-nav', text: '‹' });
				var yearLbl = h('span', { text: popYear + '年' });
				var nextBtn = h('button', { type: 'button', className: 'dsh-month-pop-nav', text: '›' });
				prevBtn.addEventListener('click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); popYear -= 1; paintMonthPop(); });
				nextBtn.addEventListener('click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); popYear += 1; paintMonthPop(); });
				monthPop.appendChild(h('div', { className: 'dsh-month-pop-hd' }, [prevBtn, yearLbl, nextBtn]));
				var grid = h('div', { className: 'dsh-month-pop-grid' });
				for (var mi = 1; mi <= 12; mi += 1) {
					(function (mNum) {
						var mm = mNum < 10 ? ('0' + mNum) : String(mNum);
						var ym = popYear + '-' + mm;
						var item = h('button', {
							type: 'button',
							className: 'dsh-month-pop-item' + (ym === dashState.month ? ' is-active' : ''),
							text: mNum + '月',
						});
						item.addEventListener('click', function (e) {
							if (e && e.stopPropagation) e.stopPropagation();
							monthInput.value = ym;
							monthPop.style.display = 'none';
							applyMonth(ym);
						});
						grid.appendChild(item);
					})(mi);
				}
				monthPop.appendChild(grid);
			};
			var toggleMonthPop = function (e) {
				if (e && e.stopPropagation) e.stopPropagation();
				var isOpen = monthPop.style.display === 'block';
				if (isOpen) {
					monthPop.style.display = 'none';
					return;
				}
				var curY = Number(String(monthInput.value || dashState.month || '').slice(0, 4));
				if (Number.isFinite(curY) && curY > 2000) popYear = curY;
				paintMonthPop();
				monthPop.style.display = 'block';
			};
			monthBtn.addEventListener('click', toggleMonthPop);
			monthInput.addEventListener('click', toggleMonthPop);
			activeMonthPop = monthPop;
			activeMonthControl = monthControl;
			if (!monthPopDocHooked) {
				monthPopDocHooked = true;
				document.addEventListener('click', function (e) {
					if (!activeMonthPop || activeMonthPop.style.display === 'none') return;
					var tgt = e && e.target;
					if (tgt && activeMonthControl && activeMonthControl.contains && activeMonthControl.contains(tgt)) return;
					activeMonthPop.style.display = 'none';
				});
			}
		}

		var setDay = function (iso) {
			dashState.day = iso;
			dayInput.value = iso;
			loadDashboardData('day', false);
		};
		dayInput.addEventListener('change', function () {
			var v = String(dayInput.value || '').trim();
			if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v !== dashState.day) setDay(v);
		});
		dayInput.addEventListener('input', function () {
			var v = String(dayInput.value || '').trim();
			if (/^20\d{2}-\d{2}-\d{2}$/.test(v) && v !== dashState.day) setDay(v);
		});
		dayTodayBtn.addEventListener('click', function () { setDay(isoOf(new Date(Date.now()))); });
		dayYestBtn.addEventListener('click', function () { setDay(isoOf(new Date(Date.now() - 86400000))); });
		dayBeforeBtn.addEventListener('click', function () { setDay(isoOf(new Date(Date.now() - 2 * 86400000))); });

		refTotalBtn.addEventListener('click', function () { loadDashboardData('total', false); });
		refMonthBtn.addEventListener('click', function () { loadDashboardData('month', false); });
		refDayBtn.addEventListener('click', function () { loadDashboardData('dayAll', false); });
		refBtn.addEventListener('click', function () { loadDashboardData('all', false); });

		if (!window.__dshHomeResizeHooked) {
			window.__dshHomeResizeHooked = true;
			var resizeTimer = null;
			window.addEventListener('resize', function () {
				window.clearTimeout(resizeTimer);
				resizeTimer = window.setTimeout(drawDashboardChart, 150);
			});
		}

		paintDashboard();
	}

	function activateTabDom(tabId) {
		var header = tabHeader();
		var appBody = byId(document, 'LAY_app_body');
		if (!header || !appBody) return;
		var lis = Array.prototype.slice.call(header.querySelectorAll('li'));
		var items = bodyItemsOf(appBody);
		var targetIdx = -1;
		for (var i = 0; i < lis.length; i += 1) {
			var match = String(lis[i].getAttribute('lay-id') || '') === tabId;
			if (match) targetIdx = i;
			lis[i].className = String(lis[i].className || '').replace(/\blayui-this\b/g, '').trim()
				+ (match ? ' layui-this' : '');
		}
		for (var j = 0; j < items.length; j += 1) {
			var show = j === targetIdx;
			items[j].className = String(items[j].className || '').replace(/\blayui-show\b/g, '').trim()
				+ (show ? ' layui-show' : '');
		}
	}

	function ensureHomeDataLoaded() {
		if (dashState.inited || dashState.loading) return;
		dashState.inited = true;
		if (!loadHomeCache()) {
			dashState.statusText = '正在初始化数据…';
			dashState.statusBad = false;
		}
		paintDashboard();
		var initRunId = dashState.runId;
		window.setTimeout(function () {
			if (dashState.loading || dashState.runId !== initRunId) return;
			loadDashboardData('all', false);
		}, 0);
	}

	function syncHeaderHomeBtn(nativeLi) {
		var btn = byId(document, 'dsh-header-home-btn');
		if (!btn) return;
		var active = Boolean(nativeLi && String(nativeLi.className || '').indexOf('layui-this') >= 0);
		var cleaned = String(btn.className || '').replace(/\bdsh-active\b/g, '').trim();
		btn.className = active ? (cleaned ? cleaned + ' dsh-active' : 'dsh-active') : cleaned;
	}

	function mountHeaderHomeBtn(nativeLi, activateHome, header) {
		var refreshBtn = byId(document, 'refresh-frame-btn');
		var navCtrl = (refreshBtn && refreshBtn.parentNode)
			|| (document.querySelector ? document.querySelector('.header .header-nav-controls, .header-nav-controls') : null);
		if (!navCtrl) return false;
		if (!byId(document, 'dsh-header-home-btn')) {
			var homeBtn = document.createElement('button');
			homeBtn.type = 'button';
			homeBtn.id = 'dsh-header-home-btn';
			homeBtn.className = 'nav-control-btn dsh-header-home-btn';
			homeBtn.title = '主页仪表盘（点击查看统计）';
			var icon = document.createElement('i');
			icon.className = 'layui-icon layui-icon-home';
			try { if (icon.style) icon.style.cssText = 'font-size:16px;line-height:1;'; } catch (error) { /* ignore */ }
			homeBtn.appendChild(icon);
			homeBtn.addEventListener('click', function (event) {
				if (event) {
					if (event.preventDefault) event.preventDefault();
					if (event.stopPropagation) event.stopPropagation();
				}
				activateHome();
			});
			if (refreshBtn && refreshBtn.parentNode === navCtrl) {
				navCtrl.insertBefore(homeBtn, refreshBtn.nextSibling || null);
			} else {
				navCtrl.appendChild(homeBtn);
			}
		}
		// 顶栏已挂载独立小房子按钮后，隐藏页签条上的原始小房子页签（保留 DOM 占位以维持索引对齐与首个可见页签可关闭）
		hideElementImportant(nativeLi);
		syncHeaderHomeBtn(nativeLi);
		if (header) {
			header.__dshHomeNativeLi = nativeLi;
			var obsOk = setupHeaderObserver(header);
			if (!obsOk && !header.__dshHomeBtnSync) {
				header.__dshHomeBtnSync = true;
				header.addEventListener('click', function () {
					window.setTimeout(function () { syncHeaderHomeBtn(nativeLi); }, 20);
				});
			}
		}
		return true;
	}

	function prepareHomePane(pane) {
		if (!pane) return;
		pane.setAttribute('data-dsh-home', '1');
		if (pane.style) { pane.style.overflowY = 'auto'; pane.style.overflowX = 'hidden'; }
		renderDashboard(pane, { splitList: true });
	}

	function bindNativeHomeTab(header) {
		var appBody = byId(document, 'LAY_app_body');
		if (!header || !appBody) return;
		var lis = header.querySelectorAll('li');
		var nativeLi = null;
		var nativeIdx = -1;
		for (var i = 0; i < lis.length; i += 1) {
			if (isHomeTabLi(lis[i])) {
				nativeLi = lis[i];
				nativeIdx = i;
				break;
			}
		}
		if (!nativeLi) return;
		var activateHome = function () {
			var tabId = String(nativeLi.getAttribute && nativeLi.getAttribute('lay-id') || '') || 'home/console.html';
			try {
				var w = pageWindow();
				if (w && w.layui && w.layui.element && typeof w.layui.element.tabChange === 'function') {
					w.layui.element.tabChange('layadmin-layout-tabs', tabId);
				}
			} catch (error) { /* fallback to activateTabDom below */ }
			activateTabDom(tabId);
			if (!byId(document, 'dsh-home-root')) {
				var curLis = Array.prototype.slice.call(header.querySelectorAll('li'));
				var idx = curLis.indexOf(nativeLi);
				var curItems = bodyItemsOf(appBody);
				if (idx >= 0 && curItems[idx]) {
					prepareHomePane(curItems[idx]);
				}
			}
			ensureHomeDataLoaded();
			syncHeaderHomeBtn(nativeLi);
			window.setTimeout(drawDashboardChart, 30);
		};
		mountHeaderHomeBtn(nativeLi, activateHome, header);
		if (nativeLi.__dshHomeBound) return;
		nativeLi.__dshHomeBound = true;
		try { nativeLi.title = '主页仪表盘（点击查看统计）'; } catch (error) { /* ignore */ }
		var items = bodyItemsOf(appBody);
		var pane = nativeIdx >= 0 ? items[nativeIdx] : null;
		if (pane) {
			prepareHomePane(pane);
			if (String(nativeLi.className || '').indexOf('layui-this') >= 0) {
				ensureHomeDataLoaded();
				syncHeaderHomeBtn(nativeLi);
			}
		}
		nativeLi.addEventListener('click', activateHome);
		// 每次打开或刷新 /Home/Main 时，除了主页再默认打开一个「邀约列表」页签，并保持当前焦点停留在主页
		// Firefox 沙箱下 layui/index 可能晚于脚本挂载，这里带短重试并在未出现时兜底 openManually / 侧边栏菜单点击
		if (!header.__dshDefaultListOpened) {
			header.__dshDefaultListOpened = true;
			var hasYaoyueListTabNow = function () {
				var curTabs = header.querySelectorAll('li');
				for (var ti = 0; ti < curTabs.length; ti += 1) {
					if (String(curTabs[ti].getAttribute && curTabs[ti].getAttribute('lay-id') || '').indexOf(LIST_PAGE_PATH) >= 0) {
						return true;
					}
				}
				return false;
			};
			var ensureDefaultListTab = function (attempt) {
				if (hasYaoyueListTabNow()) {
					activateHome();
					window.setTimeout(activateHome, 120);
					return;
				}
				if (attempt === 0) {
					openAsTab(LIST_PAGE_PATH, '邀约列表');
				} else if (attempt === 1) {
					openViaPage(LIST_PAGE_PATH, '邀约列表');
				} else if (attempt === 2) {
					var sideLink = document.querySelector
						? document.querySelector('a[lay-href*="' + LIST_PAGE_PATH + '"], [data-href*="' + LIST_PAGE_PATH + '"], [data-url*="' + LIST_PAGE_PATH + '"]')
						: null;
					if (sideLink && typeof sideLink.click === 'function') sideLink.click();
					else openManually(LIST_PAGE_PATH, '邀约列表');
				} else {
					openManually(LIST_PAGE_PATH, '邀约列表');
				}
				window.setTimeout(function () {
					if (hasYaoyueListTabNow()) {
						activateHome();
						window.setTimeout(activateHome, 120);
					} else if (attempt < 3) {
						ensureDefaultListTab(attempt + 1);
					} else {
						activateHome();
					}
				}, attempt === 0 ? 180 : (attempt === 1 ? 350 : 500));
			};
			if (!hasYaoyueListTabNow()) {
				// 分屏开启时右侧列表 iframe 正在加载，错峰 1600ms 再开后台页签，避免同时抢占 ASP.NET Session 锁
				if (readHomeSplit()) window.setTimeout(function () { ensureDefaultListTab(0); }, 1600);
				else ensureDefaultListTab(0);
			}
		}
	}

	/** 单独打开列表页时，用全屏浮层打开「主 · 仪表盘」（点空白背景即可关闭）。 */
	function openHomeModal() {
		if (!document.body) return;
		var existing = byId(document, 'dsh-home-modal');
		if (existing) {
			existing.style.display = 'flex';
			window.setTimeout(drawDashboardChart, 30);
			return;
		}
		var mask = document.createElement('div');
		mask.id = 'dsh-home-modal';
		mask.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:99997;background:rgba(15,23,42,.48);'
			+ 'display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box;';
		var box = document.createElement('div');
		box.style.cssText = 'width:min(1220px,95vw);max-height:92vh;overflow-y:auto;overflow-x:hidden;background:#f4f6f9;border-radius:12px;'
			+ 'position:relative;box-shadow:0 12px 38px rgba(0,0,0,.28);';
		var pane = document.createElement('div');
		mask.addEventListener('click', function (event) { if (event && event.target === mask) mask.remove(); });
		box.appendChild(pane);
		mask.appendChild(box);
		document.body.appendChild(mask);
		renderDashboard(pane);
		ensureHomeDataLoaded();
	}

	/* ==================================================================
	 * 08c quick-fill —— 仪表盘「快捷填表 & 定时抢号」折叠区（实时基地/社区联动 · 兼容工作台 JSON · 凌晨定时队列）
	 * ================================================================== */

	var QF_QUEUE_KEY_PREFIX = 'wx-invite-helper-snipe-queue:';
	var QF_LOCK_KEY_PREFIX = 'wx-invite-helper-snipe-lock:';
	var QF_PIN_KEY_PREFIX = 'wx-invite-helper-pin-';
	var QF_TAB_ID = 'tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
	var QF_MAX_LATE_MS = 10 * 60 * 1000;
	var QF_LOCK_TTL_MS = 120 * 1000;
	var QF_MAX_SLOT_RETRIES = 6;
	var QF_BATCH_GAP_MS = 150;
	var QF_RETRY_GAP_MS = 120;
	var QF_WARMUP_LEAD_MS = 20000;
	var QF_META_FRESH_MS = 10 * 60 * 1000;
	var QF_PRECHECK_MAX_RETRIES = 3;
	var QF_PRECHECK_RETRY_MS = 280;
	var QF_SLOT_ERR_MAX_RETRIES = 2;
	var QF_SLOT_ERR_RETRY_MS = 250;

	var qfFormMeta = null;
	var qfFormMetaFetchedAt = 0;
	var qfFormMetaPromise = null;
	var qfWarmupInFlight = false;
	var qfOrgCache = {};
	var qfSchedTimer = null;
	var qfSchedFast = false;
	var qfExecuting = false;
	var qfWakeLock = null;
	var qfActiveHost = null;
	var qfActiveRenderers = [];
	var qfLookupQueue = [];
	var qfLookupBusy = false;

	function qfQueueKey() {
		return QF_QUEUE_KEY_PREFIX + currentAccountCacheKey();
	}

	function qfLockKey(taskId) {
		return QF_LOCK_KEY_PREFIX + currentAccountCacheKey() + ':' + String(taskId || '');
	}

	function qfReadQueue() {
		var raw = lsJson(qfQueueKey(), []);
		return Array.isArray(raw) ? raw : [];
	}

	function qfSaveQueue(list) {
		var clean = Array.isArray(list) ? list.slice(0, 60) : [];
		try {
			if (window.localStorage) window.localStorage.setItem(qfQueueKey(), JSON.stringify(clean));
		} catch (e) { /* ignore */ }
		qfNotifyRenderers();
		qfSyncWakeLock(clean);
		return clean;
	}

	function qfNotifyRenderers() {
		for (var i = qfActiveRenderers.length - 1; i >= 0; i -= 1) {
			try { qfActiveRenderers[i](); } catch (e) { /* ignore */ }
		}
	}

	function qfSyncWakeLock(tasks) {
		var summary = summarizeScheduleQueue(tasks, Date.now());
		var need = summary.pendingCount > 0 || summary.runningCount > 0;
		try {
			if (need && !qfWakeLock && typeof navigator !== 'undefined' && navigator && navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
				navigator.wakeLock.request('screen').then(function (sentinel) {
					qfWakeLock = sentinel;
					if (sentinel && typeof sentinel.addEventListener === 'function') {
						sentinel.addEventListener('release', function () { qfWakeLock = null; });
					}
				}).catch(function () { /* 浏览器策略拒绝或后台页签，静默降级 */ });
			} else if (!need && qfWakeLock && typeof qfWakeLock.release === 'function') {
				var old = qfWakeLock;
				qfWakeLock = null;
				old.release().catch(function () { /* ignore */ });
			}
		} catch (e) { /* ignore */ }
	}

	function ensureQuickFillStyles() {
		ensureStyle('dsh-quickfill-styles', ''
			+ '#dsh-home-root .dsh-qf-sec{padding:10px 14px;margin-bottom:14px}'
			+ '#dsh-home-root .dsh-qf-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;user-select:none}'
			+ '#dsh-home-root .dsh-qf-bar-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}'
			+ '#dsh-home-root .dsh-qf-title{font-size:13px;font-weight:700;color:#111827}'
			+ '#dsh-home-root .dsh-qf-sub{font-size:11px;color:#6b7280}'
			+ '#dsh-home-root .dsh-qf-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;font-variant-numeric:tabular-nums}'
			+ '#dsh-home-root .dsh-qf-badge.is-running{background:#ecfdf5;color:#047857;border-color:#a7f3d0}'
			+ '#dsh-home-root .dsh-qf-badge.is-warn{background:#fefce8;color:#b45309;border-color:#fde68a}'
			+ '#dsh-home-root .dsh-qf-body{margin-top:12px;padding-top:12px;border-top:1px solid #f1f5f9}'
			+ '#dsh-home-root .dsh-qf-body.is-collapsed{display:none}'
			+ '#dsh-home-root .dsh-qf-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 10px}'
			+ '@media (max-width:780px){#dsh-home-root .dsh-qf-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}'
			+ '@media (max-width:520px){#dsh-home-root .dsh-qf-grid{grid-template-columns:1fr}}'
			+ '#dsh-home-root .dsh-qf-field{display:flex;flex-direction:column;gap:4px;min-width:0}'
			+ '#dsh-home-root .dsh-qf-field label{font-size:11px;font-weight:600;color:#475569}'
			+ '#dsh-home-root .dsh-qf-field .dsh-input{width:100%;box-sizing:border-box;padding:5px 8px;font-size:12px}'
			+ '#dsh-home-root .dsh-qf-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-top:10px}'
			+ '#dsh-home-root .dsh-qf-inline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}'
			+ '#dsh-home-root .dsh-qf-json-wrap{margin-bottom:10px;padding:8px 10px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;display:none}'
			+ '#dsh-home-root .dsh-qf-json-wrap.is-open{display:block}'
			+ '#dsh-home-root .dsh-qf-json-area{width:100%;box-sizing:border-box;height:74px;font-family:monospace;font-size:11px;padding:6px;border:1px solid #cbd5e1;border-radius:6px;resize:vertical}'
			+ '#dsh-home-root .dsh-qf-status{font-size:12px;color:#475569;min-height:16px}'
			+ '#dsh-home-root .dsh-qf-status.is-err{color:#b91c1c;font-weight:600}'
			+ '#dsh-home-root .dsh-qf-status.is-ok{color:#047857;font-weight:600}'
			+ '#dsh-home-root .dsh-qf-queue{margin-top:12px;padding-top:10px;border-top:1px solid #f1f5f9}'
			+ '#dsh-home-root .dsh-qf-queue-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-size:12px;font-weight:700;color:#334155}'
			+ '#dsh-home-root .dsh-qf-list{display:flex;flex-direction:column;gap:6px}'
			+ '#dsh-home-root .dsh-qf-item{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:7px 10px;border-radius:8px;border:1px solid #e5e7eb;background:#f8fafc;font-size:12px}'
			+ '#dsh-home-root .dsh-qf-item.is-success{background:#ecfdf5;border-color:#a7f3d0}'
			+ '#dsh-home-root .dsh-qf-item.is-failed,#dsh-home-root .dsh-qf-item.is-expired{background:#fef2f2;border-color:#fecaca}'
			+ '#dsh-home-root .dsh-qf-item.is-running{background:#eff6ff;border-color:#bfdbfe}'
			+ '#dsh-home-root .dsh-qf-item-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 220px}'
			+ '#dsh-home-root .dsh-qf-item-title{font-weight:600;color:#111827;word-break:break-all}'
			+ '#dsh-home-root .dsh-qf-item-meta{font-size:11px;color:#64748b;font-variant-numeric:tabular-nums}'
			+ '#dsh-home-root .dsh-qf-item-ops{display:flex;align-items:center;gap:6px;flex-wrap:wrap}'
			+ '#dsh-home-root .dsh-qf-btn-amber{background:linear-gradient(180deg,#fffbeb 0%,#fef3c7 100%);border-color:#fcd34d;color:#92400e;font-weight:600}'
			+ '#dsh-home-root .dsh-qf-btn-amber:hover:not(:disabled){background:linear-gradient(180deg,#fef3c7 0%,#fde68a 100%);border-color:#f59e0b;color:#78350f}'
			+ '.dsh-qf-modal-mask{position:fixed;top:0;right:0;bottom:0;left:0;z-index:99999;background:rgba(15,23,42,.48);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}'
			+ '.dsh-qf-modal{width:min(480px,94vw);background:#fff;border-radius:12px;padding:16px 18px;box-shadow:0 16px 40px rgba(15,23,42,.26);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937;font-size:13px}'
			+ '.dsh-qf-modal-hd{font-size:15px;font-weight:700;color:#111827;margin-bottom:8px}'
			+ '.dsh-qf-modal-warn{background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.5;margin-bottom:10px}'
			+ '.dsh-qf-modal-summary{background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.65;margin-bottom:12px;white-space:pre-line}'
			+ '.dsh-qf-modal-ft{display:flex;justify-content:flex-end;gap:8px}');
	}

	function qfEl(tag, attrs, children) {
		var el = document.createElement(tag);
		if (attrs) {
			Object.keys(attrs).forEach(function (k) {
				if (k === 'id') el.id = attrs[k];
				else if (k === 'text') el.textContent = attrs[k];
				else if (k === 'className') el.className = attrs[k];
				else if (k === 'css') el.style.cssText = attrs[k];
				else if (k === 'value') el.value = attrs[k];
				else if (k === 'checked') el.checked = Boolean(attrs[k]);
				else el.setAttribute(k, attrs[k]);
			});
		}
		(children || []).forEach(function (c) {
			if (c == null) return;
			el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
		});
		return el;
	}

	function fetchPostFormMeta(force) {
		if (qfFormMeta && !force) return Promise.resolve(qfFormMeta);
		if (qfFormMetaPromise && !force) return qfFormMetaPromise;
		qfFormMetaPromise = siteFetch(WX_FORM, { credentials: 'same-origin' }).then(function (r) {
			var status = r && r.status != null ? Number(r.status) : 200;
			var finalUrl = String((r && r.url) || '');
			return (r && typeof r.text === 'function' ? r.text() : Promise.resolve('')).then(function (html) {
				return { ok: !(r && r.ok === false), status: status, finalUrl: finalUrl, html: String(html || '') };
			});
		}).then(function (res) {
			var txt = res.html;
			if (!res.ok) {
				var diagHttp = describePostFormMetaFailure(res.status, res.finalUrl, txt);
				var errHttp = new Error(diagHttp.message);
				errHttp.isAuthExpired = diagHttp.isAuthExpired;
				throw errHttp;
			}
			var meta = parsePostFormMetaFromHtml(txt);
			if (!meta.bases.length) {
				var diag = describePostFormMetaFailure(res.status, res.finalUrl, txt);
				var errParse = new Error(diag.message);
				errParse.isAuthExpired = diag.isAuthExpired;
				throw errParse;
			}
			qfFormMeta = meta;
			qfFormMetaFetchedAt = Date.now();
			qfFormMetaPromise = null;
			return meta;
		}).catch(function (err) {
			qfFormMetaPromise = null;
			throw err;
		});
		return qfFormMetaPromise;
	}

	function fetchCommunitiesByBase(jdUserSn) {
		var key = String(jdUserSn || '').trim();
		if (!key) return Promise.resolve([]);
		if (Array.isArray(qfOrgCache[key])) return Promise.resolve(qfOrgCache[key]);
		return fetchPostFormMeta().then(function (meta) {
			return siteFetch(meta.orgActionUrl, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
				body: 'req.data_json=' + encodeURIComponent(JSON.stringify({ jd_user_sn: key })),
			});
		}).then(function (r) {
			if (r && r.ok === false) throw new Error('HTTP ' + r.status);
			return r.json();
		}).then(function (j) {
			if (!j || j.code !== 0) throw new Error((j && j.msg) || '拉取社区失败');
			var data = j.data;
			if (typeof data === 'string') {
				try { data = JSON.parse(data); } catch (e) { data = {}; }
			}
			var list = [];
			if (data && typeof data === 'object' && !Array.isArray(data)) {
				Object.keys(data).forEach(function (label) {
					var val = String(data[label] == null ? '' : data[label]).trim();
					if (val) list.push({ value: val, label: String(label || val).trim() });
				});
			} else if (Array.isArray(data)) {
				data.forEach(function (item) {
					if (!item || typeof item !== 'object') return;
					var v = String(item.value != null ? item.value : (item.id != null ? item.id : '')).trim();
					var l = String(item.label != null ? item.label : (item.name || item.text || v)).trim();
					if (v) list.push({ value: v, label: l || v });
				});
			}
			qfOrgCache[key] = list;
			return list;
		});
	}

	function qfFormatDateTimeLocal(ts) {
		var d = new Date(ts);
		var pad = function (n) { return n < 10 ? ('0' + n) : String(n); };
		return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
			+ 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
	}

	function qfFormatReadableTime(ts) {
		var d = new Date(ts);
		if (!Number.isFinite(d.getTime())) return '—';
		var pad = function (n) { return n < 10 ? ('0' + n) : String(n); };
		return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' '
			+ pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
	}

	function qfNextMidnightTs(secOffset) {
		var d = new Date();
		d.setDate(d.getDate() + 1);
		var sec = Number.isFinite(Number(secOffset)) ? Number(secOffset) : 0;
		d.setHours(0, 0, sec, 0);
		return d.getTime();
	}

	function qfDraftContactLabel(draft) {
		var d = draft || {};
		var parts = [];
		if (d.wechat_username) parts.push('微信:' + d.wechat_username);
		if (d.wechat_user_id) parts.push('微信号:' + d.wechat_user_id);
		if (d.boss_username) parts.push('BOSS:' + d.boss_username);
		return parts.join(' / ') || '未填联系人';
	}

	function qfDraftToFillPayload(draft) {
		var d = draft || {};
		return {
			c_date: today(),
			jd_user_sn: d.jd_user_sn || '',
			organize_id: d.organize_id || '',
			zp_channel: d.zp_channel || FIXED.channel,
			post: d.post || '',
			gender: d.gender || FIXED.gender,
			wechat_username: d.wechat_username || '',
			wechat_user_id: d.wechat_user_id || '',
			boss_username: d.boss_username || '',
		};
	}

	function qfAcquireTaskLock(taskId) {
		var key = qfLockKey(taskId);
		var now = Date.now();
		try {
			var cur = lsJson(key, null);
			if (cur && cur.tabId && cur.tabId !== QF_TAB_ID && (now - Number(cur.at || 0)) < QF_LOCK_TTL_MS) {
				return Promise.resolve(false);
			}
			if (window.localStorage) {
				window.localStorage.setItem(key, JSON.stringify({ tabId: QF_TAB_ID, at: now }));
			}
		} catch (e) {
			return Promise.resolve(true);
		}
		return new Promise(function (resolve) {
			window.setTimeout(function () {
				var verify = lsJson(key, null);
				resolve(Boolean(verify && verify.tabId === QF_TAB_ID));
			}, 120);
		});
	}

	function qfReleaseTaskLock(taskId) {
		try {
			var key = qfLockKey(taskId);
			var cur = lsJson(key, null);
			if (cur && cur.tabId === QF_TAB_ID && window.localStorage) {
				window.localStorage.removeItem(key);
			}
		} catch (e) { /* ignore */ }
	}

	function qfFetchPostMetaWithRetry(maxAttempts, retryGapMs) {
		var limit = Math.max(1, Number(maxAttempts) || QF_PRECHECK_MAX_RETRIES);
		var gap = Math.max(50, Number(retryGapMs) || QF_PRECHECK_RETRY_MS);
		var attempt = function (n) {
			return fetchPostFormMeta(true).catch(function (err) {
				if ((err && err.isAuthExpired) || n >= limit) throw err;
				return new Promise(function (resolve, reject) {
					window.setTimeout(function () {
						attempt(n + 1).then(resolve, reject);
					}, gap);
				});
			});
		};
		return attempt(1);
	}

	function qfCheckSessionAlive() {
		return qfFetchPostMetaWithRetry(QF_PRECHECK_MAX_RETRIES, QF_PRECHECK_RETRY_MS);
	}

	/** 批次启动取元数据：10 分钟内刚预热/拉取过则零点直打，不再发 GET /Post；否则短重试并在非登录过期时降级沿用旧缓存。 */
	function qfGetBatchMeta() {
		var nowTs = Date.now();
		if (qfFormMeta && qfFormMeta.postActionUrl && qfFormMetaFetchedAt > 0 && (nowTs - qfFormMetaFetchedAt) <= QF_META_FRESH_MS) {
			return Promise.resolve(qfFormMeta);
		}
		return qfCheckSessionAlive().catch(function (err) {
			if ((!err || !err.isAuthExpired) && qfFormMeta && qfFormMeta.postActionUrl) {
				console.log('[邀约助手·定时抢号] 零点预检遇瞬时异常，降级沿用已缓存接口地址直打：' + (err && err.message ? err.message : err));
				return qfFormMeta;
			}
			throw err;
		});
	}

	function qfLookupCreatedNumberCode(draft, cDate) {
		var criteria = {
			organize_id: String(draft.organize_id || '').trim(),
			boss_username: String(draft.boss_username || '').trim(),
			wechat_username: String(draft.wechat_username || '').trim(),
			wechat_user_id: String(draft.wechat_user_id || '').trim(),
			c_date: String(cDate || '').trim(),
		};
		var kw = String(criteria.wechat_username || criteria.boss_username || criteria.wechat_user_id || '').trim();
		return resolveListMeta().then(function (meta) {
			return queryListPage(meta, { organizeId: criteria.organize_id, keywords: kw }, 1, 5).then(function (res) {
				var row = pickNewestCreatedRow(res && res.rows, criteria);
				if (!row && kw) {
					return queryListPage(meta, { organizeId: criteria.organize_id }, 1, 5).then(function (res2) {
						return pickNewestCreatedRow(res2 && res2.rows, criteria);
					});
				}
				return row;
			});
		}).then(function (row) {
			return row && row.number_code ? String(row.number_code) : '';
		}).catch(function () {
			return '';
		});
	}

	function qfUpdateTask(taskId, patch) {
		var list = qfReadQueue();
		var changed = false;
		for (var i = 0; i < list.length; i += 1) {
			if (list[i] && list[i].id === taskId) {
				Object.keys(patch).forEach(function (k) { list[i][k] = patch[k]; });
				changed = true;
				break;
			}
		}
		if (changed) qfSaveQueue(list);
		return changed;
	}

	function qfEnqueueNumberLookup(taskId, draft, cDate) {
		qfLookupQueue.push({ taskId: taskId, draft: draft, cDate: cDate });
		if (qfLookupBusy) return;
		qfLookupBusy = true;
		var drain = function () {
			if (!qfLookupQueue.length) {
				qfLookupBusy = false;
				return;
			}
			var job = qfLookupQueue.shift();
			qfLookupCreatedNumberCode(job.draft, job.cDate).then(function (code) {
				qfUpdateTask(job.taskId, {
					numberCode: code || '',
					lookupPending: false,
				});
			}).catch(function () {
				qfUpdateTask(job.taskId, { lookupPending: false });
			}).then(function () {
				window.setTimeout(drain, 200);
			});
		};
		window.setTimeout(drain, 300);
	}

	function qfVerifySlotReallyFull(organizeId, slot) {
		return askCount(organizeId, slot.date).then(function (txt) {
			var rule = parseRule(txt);
			if (!rule || rule.ok === false) return true;
			var targetHour = String(slot.hour || '').padStart(2, '0');
			var hNum = parseInt(targetHour, 10);
			if (!Number.isFinite(hNum)) return false;
			var winFrom = Number(rule.from);
			var winTo = Number(rule.to);
			if (Number.isFinite(winFrom) && Number.isFinite(winTo) && winTo > winFrom && (hNum < winFrom || hNum >= winTo)) {
				return true;
			}
			var hours = Array.isArray(rule.hours) ? rule.hours : [];
			for (var i = 0; i < hours.length; i += 1) {
				if (String(hours[i].hour || '').padStart(2, '0') === targetHour) {
					return Number(hours[i].count || 0) >= Number(rule.cap || 0);
				}
			}
			return true;
		}).catch(function () {
			return false;
		});
	}

	function qfExecuteSingleTask(task, batchMeta) {
		var taskId = task.id;
		return qfAcquireTaskLock(taskId).then(function (gotLock) {
			if (!gotLock) return;
			// 回读确认仍为 pending，避免并发重入
			var latest = qfReadQueue().find(function (t) { return t && t.id === taskId; });
			if (!latest || latest.status !== 'pending') {
				qfReleaseTaskLock(taskId);
				return;
			}
			qfUpdateTask(taskId, { status: 'running', error: '', runningNote: '正在查空档并提交…', retryCount: 0, startedAt: Date.now() });
			var draft = latest.draft || {};
			var cDate = today();
			var excludedSlotKeys = {};
			var retryCount = 0;
			var slotErrRetry = 0;

			var metaPromise = batchMeta ? Promise.resolve(batchMeta) : qfGetBatchMeta();
			return metaPromise.then(function (meta) {
				var attempt = function () {
					return nearestSlot(draft.organize_id, {
						dateMode: draft.dateMode || 'auto',
						targetDate: draft.targetDate || '',
						excludedSlotKeys: excludedSlotKeys,
						// 抢号通常只开放当天：auto 模式下当天全满后最多只多探次日 1 天，未开放即放弃
						maxDays: draft.dateMode === 'fixed' ? 1 : 2,
					}).then(function (slot) {
						if (!slot || !slot.ok) {
							var errMsg = (slot && slot.error) || '未找到可约空档';
							var looksTransient = /GetYyCount|格式|为空|网络|超时/.test(errMsg) && !/满|无可用|已满|不可预约/.test(errMsg);
							if (looksTransient && slotErrRetry < QF_SLOT_ERR_MAX_RETRIES) {
								slotErrRetry += 1;
								qfUpdateTask(taskId, {
									runningNote: '零点查空档遇瞬时异常，正在第 ' + slotErrRetry + ' 次重试…',
								});
								return new Promise(function (resolve, reject) {
									window.setTimeout(function () {
										attempt().then(resolve, reject);
									}, QF_SLOT_ERR_RETRY_MS);
								});
							}
							if (retryCount > 0) errMsg = '已冲突换档重试 ' + retryCount + ' 次，仍无可用空档（' + errMsg + '）';
							throw new Error(errMsg);
						}
						var body = buildPostActionBody(draft, slot, cDate);
						return siteFetch(meta.postActionUrl, {
							method: 'POST',
							credentials: 'same-origin',
							headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
							body: body,
						}).then(function (r) {
							if (r && r.ok === false) throw new Error('提交接口 HTTP ' + r.status + '（为防重复未自动重试）');
							return r.json();
						}).then(function (j) {
							if (j && j.code === 0) {
								var slotText = slot.date + ' ' + slot.hour + ':' + slot.minute;
								qfUpdateTask(taskId, {
									status: 'success',
									resultSlot: slotText,
									numberCode: '',
									lookupPending: true,
									retryCount: retryCount,
									runningNote: '',
									error: '',
									executedAt: Date.now(),
								});
								console.log('[邀约助手·定时抢号] 提交成功：' + (draft.communityName || draft.organize_id) + ' ' + slotText
									+ (retryCount > 0 ? ('（冲突换档 ' + retryCount + ' 次）') : ''));
								// 异步后台回查序号，绝不阻塞同批次下一条抢号
								qfEnqueueNumberLookup(taskId, draft, cDate);
								return;
							}
							var serverMsg = (j && j.msg) ? String(j.msg) : '提交被站点拒绝';
							var kind = isSlotFullConflictMessage(serverMsg);
							if (kind === 'fatal' || retryCount >= QF_MAX_SLOT_RETRIES) {
								var finalErr = retryCount > 0 ? ('重试 ' + retryCount + ' 次后失败：' + serverMsg) : serverMsg;
								throw new Error(finalErr);
							}
							var confirmFull = kind === 'full'
								? Promise.resolve(true)
								: qfVerifySlotReallyFull(draft.organize_id, slot);
							return confirmFull.then(function (reallyFull) {
								if (!reallyFull) {
									throw new Error(serverMsg + '（非时段满员冲突，为防重复未重试）');
								}
								excludedSlotKeys[slot.date + '|' + slot.hour] = true;
								retryCount += 1;
								qfUpdateTask(taskId, {
									retryCount: retryCount,
									runningNote: slot.hour + ':00 已满，正在第 ' + retryCount + ' 次换档补抢…',
								});
								return new Promise(function (resolve, reject) {
									window.setTimeout(function () {
										attempt().then(resolve, reject);
									}, QF_RETRY_GAP_MS);
								});
							});
						});
					});
				};
				return attempt();
			}).catch(function (err) {
				var msg = String(err && err.message ? err.message : err || '未知错误');
				qfUpdateTask(taskId, {
					status: 'failed',
					retryCount: retryCount,
					runningNote: '',
					error: msg,
					executedAt: Date.now(),
				});
				console.log('[邀约助手·定时抢号] 提交失败：' + msg);
			}).then(function () {
				qfReleaseTaskLock(taskId);
			});
		});
	}

	function qfTickScheduler() {
		var list = qfReadQueue();
		var nowTs = Date.now();
		var expiredChanged = false;
		var dueTasks = [];
		for (var i = 0; i < list.length; i += 1) {
			var t = list[i];
			var state = evaluateScheduleTask(t, nowTs, QF_MAX_LATE_MS);
			if (state === 'expired') {
				t.status = 'expired';
				t.error = '已错过预定时间超过 10 分钟，为防误提交已自动中止（可点「手动填表」）';
				t.executedAt = nowTs;
				expiredChanged = true;
			} else if (state === 'due') {
				dueTasks.push(t);
			}
		}
		if (expiredChanged) qfSaveQueue(list);
		qfNotifyRenderers();

		var summary = summarizeScheduleQueue(list, nowTs);
		var wantFast = summary.pendingCount > 0 && summary.nextDelayMs >= 0 && summary.nextDelayMs <= 30000;
		if (wantFast !== qfSchedFast) {
			qfSchedFast = wantFast;
			qfStartScheduler();
		}
		if (!qfExecuting && !qfWarmupInFlight && summary.pendingCount > 0
			&& shouldWarmupPostFormMeta(summary.nextDelayMs, qfFormMetaFetchedAt, nowTs, QF_WARMUP_LEAD_MS, 5 * 60 * 1000)) {
			qfWarmupInFlight = true;
			qfFetchPostMetaWithRetry(3, 1500).then(function () {
				qfWarmupInFlight = false;
				console.log('[邀约助手·定时抢号] 提前预热成功，到点将直打提交接口');
			}).catch(function (err) {
				qfWarmupInFlight = false;
				console.log('[邀约助手·定时抢号] 提前预热未就绪（到点仍会兜底重试）：' + (err && err.message ? err.message : err));
			});
		}
		if (qfExecuting || !dueTasks.length) return;
		dueTasks.sort(function (a, b) { return Number(a.runAtTs) - Number(b.runAtTs); });
		qfExecuting = true;
		// 优先复用预热缓存零点直打；未命中再短重试，避免零点整 GET /Post 抖动团灭整批
		qfGetBatchMeta().then(function (batchMeta) {
			var runNext = function (idx) {
				if (idx >= dueTasks.length) {
					qfExecuting = false;
					return;
				}
				qfExecuteSingleTask(dueTasks[idx], batchMeta).then(function () {
					if (idx + 1 >= dueTasks.length) {
						qfExecuting = false;
						return;
					}
					window.setTimeout(function () { runNext(idx + 1); }, QF_BATCH_GAP_MS);
				}).catch(function () {
					if (idx + 1 >= dueTasks.length) {
						qfExecuting = false;
						return;
					}
					window.setTimeout(function () { runNext(idx + 1); }, QF_BATCH_GAP_MS);
				});
			};
			runNext(0);
		}).catch(function (err) {
			var msg = String(err && err.message ? err.message : err || '登录已过期，请重新登录');
			for (var k = 0; k < dueTasks.length; k += 1) {
				qfUpdateTask(dueTasks[k].id, {
					status: 'failed',
					error: msg,
					executedAt: Date.now(),
				});
			}
			qfExecuting = false;
		});
	}

	function qfStartScheduler() {
		if (qfSchedTimer) {
			window.clearInterval(qfSchedTimer);
			qfSchedTimer = null;
		}
		var intervalMs = qfSchedFast ? 250 : 1000;
		qfSchedTimer = window.setInterval(qfTickScheduler, intervalMs);
		qfSyncWakeLock(qfReadQueue());
	}

	function qfShowConfirmModal(draft, runAtTs, onConfirm) {
		var hostDoc = topDoc() || document;
		var hostBody = hostDoc && hostDoc.body;
		if (!hostBody) return;
		var old = byId(hostDoc, 'dsh-qf-confirm-mask');
		if (old) old.remove();

		var dateDesc = draft.dateMode === 'fixed'
			? ('指定日期：' + draft.targetDate + '（若当天已满则失败，不跨日改约）')
			: '自动选最近空档（从触发当天起顺延查找）';
		var summaryText = [
			'触发时间：' + qfFormatReadableTime(runAtTs) + '（约 ' + formatCountdown(runAtTs - Date.now()) + ' 后）',
			'基地 / 社区：' + (draft.baseName || draft.jd_user_sn) + ' / ' + (draft.communityName || draft.organize_id),
			'联系人：' + qfDraftContactLabel(draft),
			'岗位 / 渠道 / 性别：' + (draft.post || '不选') + ' / ' + (draft.zp_channel || '1') + ' / ' + (draft.gender || '男'),
			'预约策略：' + dateDesc,
		].join('\n');

		var mask = hostDoc.createElement('div');
		mask.id = 'dsh-qf-confirm-mask';
		mask.className = 'dsh-qf-modal-mask';
		var box = hostDoc.createElement('div');
		box.className = 'dsh-qf-modal';
		box.innerHTML = '<div class="dsh-qf-modal-hd">确认加入「定时抢号」自动提交队列</div>'
			+ '<div class="dsh-qf-modal-warn">⚠️ 到点后将自动查询空档并<strong>直接调用站点提交接口写入系统</strong>。<br>'
			+ '请保持电脑不断电、不进入休眠、不关闭本页面且账号处于登录状态。若因休眠错过预定时间超过 10 分钟，脚本会自动中止不会补交。</div>'
			+ '<div class="dsh-qf-modal-summary"></div>'
			+ '<div class="dsh-qf-modal-ft">'
			+ '<button type="button" class="dsh-btn" data-act="cancel">取消</button>'
			+ '<button type="button" class="dsh-btn primary" data-act="ok">确认入队并定时自动提交</button>'
			+ '</div>';
		var sumNode = box.querySelector('.dsh-qf-modal-summary');
		if (sumNode) sumNode.textContent = summaryText;
		var close = function () { if (mask.parentNode) mask.parentNode.removeChild(mask); };
		box.querySelector('[data-act="cancel"]').addEventListener('click', close);
		box.querySelector('[data-act="ok"]').addEventListener('click', function () {
			close();
			if (typeof onConfirm === 'function') onConfirm();
		});
		mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
		mask.appendChild(box);
		hostBody.appendChild(mask);
	}

	function qfPinKey(kind) {
		return QF_PIN_KEY_PREFIX + String(kind || 'base') + ':' + currentAccountCacheKey();
	}

	function qfReadPins(kind) {
		var raw = lsJson(qfPinKey(kind), []);
		return Array.isArray(raw) ? raw.map(function (v) { return String(v || '').trim(); }).filter(Boolean) : [];
	}

	function qfTogglePin(kind, val) {
		var v = String(val || '').trim();
		if (!v) return qfReadPins(kind);
		var pins = qfReadPins(kind);
		var idx = pins.indexOf(v);
		if (idx >= 0) pins.splice(idx, 1);
		else pins.unshift(v);
		try {
			if (window.localStorage) window.localStorage.setItem(qfPinKey(kind), JSON.stringify(pins.slice(0, 40)));
		} catch (e) { /* ignore */ }
		return pins;
	}

	function ensurePlaceComboStyles(doc) {
		var targetDoc = doc || document;
		if (!targetDoc || !targetDoc.head) return;
		if (targetDoc.getElementById && targetDoc.getElementById('dsh-place-combo-styles')) return;
		var st = targetDoc.createElement('style');
		st.id = 'dsh-place-combo-styles';
		st.textContent = ''
			+ '.dsh-pc-wrap{position:relative;width:100%;box-sizing:border-box}'
			+ '.dsh-pc-input{width:100%;box-sizing:border-box;padding:5px 24px 5px 8px;font-size:12px;line-height:1.45;border:1px solid rgba(15,23,42,.15);border-radius:7px;background:#fff;color:#111827;outline:none;transition:border-color .15s ease,box-shadow .15s ease}'
			+ '.dsh-pc-input:focus{border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.16)}'
			+ '.dsh-pc-input.is-native{height:38px;padding:0 28px 0 10px;font-size:14px;border-color:#e6e6e6;border-radius:2px}'
			+ '.dsh-pc-arrow{position:absolute;right:8px;top:50%;transform:translateY(-50%);pointer-events:none;font-size:10px;color:#94a3b8}'
			+ '.dsh-pc-pop{position:absolute;left:0;top:calc(100% + 4px);z-index:99999;min-width:max(100%,300px);max-width:440px;max-height:286px;overflow-y:auto;background:#fff;border:1px solid #cbd5e1;border-radius:9px;box-shadow:0 12px 28px rgba(15,23,42,.16);padding:8px;box-sizing:border-box;display:none}'
			+ '.dsh-pc-pop.is-open{display:block}'
			+ '.dsh-pc-tip{font-size:11px;color:#64748b;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:6px}'
			+ '.dsh-pc-sec-lbl{font-size:11px;font-weight:700;color:#b45309;margin:4px 0 4px 2px}'
			+ '.dsh-pc-sec-lbl.is-all{color:#64748b;margin-top:6px}'
			+ '.dsh-pc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}'
			+ '.dsh-pc-opt{display:flex;align-items:center;justify-content:space-between;gap:4px;padding:5px 7px;border-radius:6px;border:1px solid #e2e8f0;background:#f8fafc;color:#1e293b;font-size:12px;cursor:pointer;user-select:none;transition:background .12s ease,border-color .12s ease,color .12s ease}'
			+ '.dsh-pc-opt:hover,.dsh-pc-opt.is-active{background:#eff6ff;border-color:#93c5fd;color:#1d4ed8}'
			+ '.dsh-pc-opt.is-selected{background:#dbeafe;border-color:#3b82f6;color:#1e40af;font-weight:600}'
			+ '.dsh-pc-opt.is-pinned{background:#fffbeb;border-color:#fde68a}'
			+ '.dsh-pc-opt.is-pinned.is-selected{background:#fef3c7;border-color:#f59e0b;color:#92400e}'
			+ '.dsh-pc-opt-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0}'
			+ '.dsh-pc-pin{border:0;background:transparent;padding:0 2px;cursor:pointer;font-size:12px;line-height:1;opacity:.35;flex:0 0 auto;transition:opacity .12s ease,transform .12s ease}'
			+ '.dsh-pc-opt:hover .dsh-pc-pin,.dsh-pc-pin.is-on{opacity:1}'
			+ '.dsh-pc-pin:hover{transform:scale(1.18)}'
			+ '.dsh-pc-empty{padding:10px 6px;text-align:center;color:#94a3b8;font-size:12px}';
		targetDoc.head.appendChild(st);
	}

	/**
	 * 通用 2 列网格增强下拉框：支持拼音模糊搜索、基地/社区双钉选置顶、方向键/回车选中、空格键首尾循环切换。
	 */
	function createPlaceCombo(opts) {
		var o = opts || {};
		var doc = o.doc || document;
		var kind = o.kind || 'base';
		ensurePlaceComboStyles(doc);

		var wrap = doc.createElement('div');
		wrap.className = 'dsh-pc-wrap';
		var input = doc.createElement('input');
		input.type = 'text';
		input.autocomplete = 'off';
		if (o.id) input.id = o.id;
		input.className = 'dsh-pc-input' + (o.inputClass ? (' ' + o.inputClass) : '');
		input.placeholder = o.placeholder || '输入拼音/汉字搜索，空格切换';
		var arrow = doc.createElement('span');
		arrow.className = 'dsh-pc-arrow';
		arrow.textContent = '▾';
		var pop = doc.createElement('div');
		pop.className = 'dsh-pc-pop';
		wrap.appendChild(input);
		wrap.appendChild(arrow);
		wrap.appendChild(pop);

		var state = {
			rawOptions: [],
			sortedOptions: [],
			visibleOptions: [],
			value: '',
			label: '',
			open: false,
			activeIdx: 0,
			query: '',
		};

		var resort = function () {
			state.sortedOptions = sortPlaceOptionsWithPins(state.rawOptions, qfReadPins(kind));
		};

		var computeVisible = function () {
			var q = String(state.query || '').trim();
			if (!q) {
				state.visibleOptions = state.sortedOptions.slice();
				return;
			}
			var scored = [];
			for (var i = 0; i < state.sortedOptions.length; i += 1) {
				var it = state.sortedOptions[i];
				var sc = matchPlaceQuery(it.label, q);
				if (sc > 0) scored.push({ item: it, score: sc, idx: i });
			}
			scored.sort(function (a, b) {
				if (b.score !== a.score) return b.score - a.score;
				if (Boolean(b.item.pinned) !== Boolean(a.item.pinned)) return b.item.pinned ? 1 : -1;
				return a.idx - b.idx;
			});
			state.visibleOptions = scored.map(function (s) { return s.item; });
		};

		var selectItem = function (item, meta) {
			var changed = item ? (state.value !== item.value) : Boolean(state.value);
			state.value = item ? item.value : '';
			state.label = item ? item.label : '';
			state.query = '';
			input.value = state.label;
			if (meta && meta.closePop !== false) closePop();
			else if (state.open) renderPop();
			if ((changed || (meta && meta.forceNotify)) && typeof o.onChange === 'function') {
				o.onChange(item || null, meta || {});
			}
		};

		var renderPop = function () {
			resort();
			computeVisible();
			pop.innerHTML = '';
			var tip = doc.createElement('div');
			tip.className = 'dsh-pc-tip';
			tip.innerHTML = '<span>拼音模糊搜 · 空格循环下一项</span><span>点 📌 钉住常用</span>';
			pop.appendChild(tip);

			var list = state.visibleOptions;
			if (!list.length) {
				var emp = doc.createElement('div');
				emp.className = 'dsh-pc-empty';
				emp.textContent = state.rawOptions.length ? '没有匹配项' : (o.emptyText || '暂无可选项');
				pop.appendChild(emp);
				return;
			}
			if (state.activeIdx >= list.length) state.activeIdx = 0;
			if (state.activeIdx < 0) state.activeIdx = list.length - 1;

			var pinnedList = [];
			var normalList = [];
			list.forEach(function (it, idx) {
				var entry = { item: it, idx: idx };
				if (it.pinned && !state.query) pinnedList.push(entry);
				else normalList.push(entry);
			});

			var appendGroup = function (entries, titleText, isAll) {
				if (!entries.length) return;
				if (titleText) {
					var lbl = doc.createElement('div');
					lbl.className = 'dsh-pc-sec-lbl' + (isAll ? ' is-all' : '');
					lbl.textContent = titleText;
					pop.appendChild(lbl);
				}
				var grid = doc.createElement('div');
				grid.className = 'dsh-pc-grid';
				entries.forEach(function (en) {
					var it = en.item;
					var btn = doc.createElement('div');
					btn.className = 'dsh-pc-opt'
						+ (it.pinned ? ' is-pinned' : '')
						+ (it.value === state.value ? ' is-selected' : '')
						+ (en.idx === state.activeIdx ? ' is-active' : '');
					var txt = doc.createElement('span');
					txt.className = 'dsh-pc-opt-txt';
					txt.textContent = it.label;
					txt.title = it.label;
					var pinBtn = doc.createElement('button');
					pinBtn.type = 'button';
					pinBtn.className = 'dsh-pc-pin' + (it.pinned ? ' is-on' : '');
					pinBtn.textContent = '📌';
					pinBtn.title = it.pinned ? '取消钉选' : '钉住置顶';
					pinBtn.addEventListener('mousedown', function (ev) {
						if (ev) { ev.preventDefault(); ev.stopPropagation(); }
						qfTogglePin(kind, it.value);
						renderPop();
					});
					btn.addEventListener('mousedown', function (ev) {
						if (ev) ev.preventDefault();
						selectItem(it, { source: 'click', closePop: true });
					});
					btn.appendChild(txt);
					btn.appendChild(pinBtn);
					grid.appendChild(btn);
				});
				pop.appendChild(grid);
			};

			if (pinnedList.length) {
				appendGroup(pinnedList, '📌 常用置顶', false);
				appendGroup(normalList, '全部选项', true);
			} else {
				appendGroup(normalList, '', false);
			}
		};

		var openPop = function () {
			if (state.open) return;
			state.open = true;
			state.query = '';
			resort();
			var curIdx = -1;
			for (var i = 0; i < state.sortedOptions.length; i += 1) {
				if (state.sortedOptions[i].value === state.value) { curIdx = i; break; }
			}
			state.activeIdx = curIdx >= 0 ? curIdx : 0;
			setClassFlag(pop, 'is-open', true);
			renderPop();
		};

		var closePop = function () {
			if (!state.open) return;
			state.open = false;
			state.query = '';
			setClassFlag(pop, 'is-open', false);
			input.value = state.label;
		};

		input.addEventListener('focus', function () {
			openPop();
			try { if (input.value && typeof input.select === 'function') input.select(); } catch (e) { /* ignore */ }
		});
		input.addEventListener('click', function () {
			if (!state.open) openPop();
		});
		input.addEventListener('input', function () {
			state.query = String(input.value || '').trim();
			state.activeIdx = 0;
			if (!state.open) {
				state.open = true;
				setClassFlag(pop, 'is-open', true);
			}
			renderPop();
		});
		input.addEventListener('keydown', function (ev) {
			if (!ev) return;
			if (ev.isComposing || ev.keyCode === 229) return;
			if (ev.key === ' ' || ev.code === 'Space') {
				ev.preventDefault();
				resort();
				var nextVal = cycleNextOptionValue(state.sortedOptions, state.value);
				if (!nextVal) return;
				var hit = null;
				for (var i = 0; i < state.sortedOptions.length; i += 1) {
					if (state.sortedOptions[i].value === nextVal) {
						hit = state.sortedOptions[i];
						state.activeIdx = i;
						break;
					}
				}
				if (hit) selectItem(hit, { source: 'space', closePop: false });
				return;
			}
			if (ev.key === 'Escape') {
				if (state.open) {
					ev.preventDefault();
					closePop();
				}
				return;
			}
			if (ev.key === 'Tab') {
				closePop();
				return;
			}
			if (!state.open && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
				ev.preventDefault();
				openPop();
				return;
			}
			if (!state.open) return;
			var len = state.visibleOptions.length;
			if (!len) return;
			if (ev.key === 'ArrowRight') {
				ev.preventDefault();
				state.activeIdx = (state.activeIdx + 1) % len;
				renderPop();
			} else if (ev.key === 'ArrowLeft') {
				ev.preventDefault();
				state.activeIdx = (state.activeIdx - 1 + len) % len;
				renderPop();
			} else if (ev.key === 'ArrowDown') {
				ev.preventDefault();
				state.activeIdx = (state.activeIdx + 2) % len;
				renderPop();
			} else if (ev.key === 'ArrowUp') {
				ev.preventDefault();
				state.activeIdx = (state.activeIdx - 2 + len * 2) % len;
				renderPop();
			} else if (ev.key === 'Enter') {
				ev.preventDefault();
				var picked = state.visibleOptions[state.activeIdx] || state.visibleOptions[0];
				if (picked) selectItem(picked, { source: 'enter', closePop: true });
			}
		});
		input.addEventListener('blur', function () {
			window.setTimeout(function () {
				var active = doc.activeElement;
				if (active && wrap.contains(active)) return;
				closePop();
			}, 120);
		});

		return {
			el: wrap,
			input: input,
			setOptions: function (list, setOpts) {
				var so = setOpts || {};
				state.rawOptions = Array.isArray(list) ? list.slice() : [];
				resort();
				var want = so.keepValue != null ? String(so.keepValue).trim() : '';
				var hit = null;
				if (want) {
					for (var i = 0; i < state.sortedOptions.length; i += 1) {
						if (state.sortedOptions[i].value === want) { hit = state.sortedOptions[i]; break; }
					}
				}
				if (!hit && so.autoSelectFirst && state.sortedOptions.length) {
					hit = state.sortedOptions[0];
				}
				state.value = hit ? hit.value : '';
				state.label = hit ? hit.label : '';
				if (!state.open) input.value = state.label;
				if (so.placeholder != null) input.placeholder = so.placeholder;
				if (state.open) renderPop();
				if (so.notify && typeof o.onChange === 'function') {
					o.onChange(hit || null, { source: 'auto' });
				}
				return hit;
			},
			setValue: function (val, fallbackLabel) {
				var v = String(val == null ? '' : val).trim();
				resort();
				var hit = null;
				for (var i = 0; i < state.sortedOptions.length; i += 1) {
					if (state.sortedOptions[i].value === v) { hit = state.sortedOptions[i]; break; }
				}
				state.value = v;
				state.label = hit ? hit.label : (v ? String(fallbackLabel || v) : '');
				if (!state.open) input.value = state.label;
				if (state.open) renderPop();
			},
			getValue: function () { return state.value; },
			getLabel: function () { return state.label; },
			close: closePop,
		};
	}

	/**
	 * 增强原生「新增」表单（/XianxiaZp/Yaoyue/Post）的基地与社区下拉：
	 * - 打开时严格保持基地/社区留白；
	 * - 基地与社区均使用 2 列网格 + 拼音模糊搜 + 钉选置顶 + 空格循环；
	 * - 选完基地后实时拉取社区并自动默认选中第 1 项（不再停在「请选择社区」）。
	 */
	function enhanceNativeFormPlaceSelects(doc) {
		if (!doc || !doc.querySelector || doc.__dshPlaceComboMounted) return;
		var jdSel = doc.querySelector('select[name="jd_user_sn"]');
		var orgSel = doc.querySelector('select[name="organize_id"]');
		if (!jdSel || !orgSel) return;
		doc.__dshPlaceComboMounted = true;

		var readSelectOpts = function (sel) {
			var out = [];
			if (!sel || !sel.options) return out;
			for (var i = 0; i < sel.options.length; i += 1) {
				var opt = sel.options[i];
				var v = String(opt.value || '').trim();
				var l = String(opt.textContent || opt.text || '').trim();
				if (!v || l === '请选择' || l === '全部') continue;
				out.push({ value: v, label: l || v });
			}
			return out;
		};

		var hideLayuiSelect = function (sel) {
			if (!sel) return;
			var sib = sel.nextElementSibling;
			if (sib && String(sib.className || '').indexOf('layui-form-select') >= 0) {
				sib.style.display = 'none';
			}
			sel.style.display = 'none';
		};

		var writeNativeOrgOptions = function (list, selectedVal) {
			orgSel.innerHTML = '';
			var ph = doc.createElement('option');
			ph.value = '';
			ph.text = '请选择';
			orgSel.appendChild(ph);
			(list || []).forEach(function (it) {
				var op = doc.createElement('option');
				op.value = it.value;
				op.text = it.label;
				op.textContent = it.label;
				orgSel.appendChild(op);
			});
			orgSel.value = selectedVal || '';
		};

		var orgCombo = createPlaceCombo({
			doc: doc,
			kind: 'org',
			placeholder: '请先选基地（选后默认第1项，空格切换）',
			inputClass: 'is-native',
			emptyText: '请先选择基地',
			onChange: function (item) {
				var v = item ? item.value : '';
				orgSel.value = v;
				if (!doc.__dshUserEdited) doc.__dshUserEdited = {};
				doc.__dshUserEdited.organize_id = true;
				syncPagePost(doc);
				if (v) refreshCount(doc);
			},
		});

		var baseCombo = createPlaceCombo({
			doc: doc,
			kind: 'base',
			placeholder: '输入拼音/汉字搜基地，空格切换',
			inputClass: 'is-native',
			onChange: function (item) {
				var v = item ? item.value : '';
				jdSel.value = v;
				if (!doc.__dshUserEdited) doc.__dshUserEdited = {};
				doc.__dshUserEdited.jd_user_sn = true;
				syncPagePost(doc);
				if (!v) {
					writeNativeOrgOptions([], '');
					orgCombo.setOptions([], { placeholder: '请先选基地' });
					return;
				}
				orgCombo.setOptions([], { placeholder: '加载社区中…' });
				fetchCommunitiesByBase(v).then(function (list) {
					var picked = orgCombo.setOptions(list, {
						autoSelectFirst: true,
						placeholder: list.length ? '拼音搜社区，空格循环下一项' : '该基地暂无社区',
					});
					var firstVal = picked ? picked.value : '';
					writeNativeOrgOptions(list, firstVal);
					if (firstVal) {
						doc.__dshUserEdited.organize_id = true;
						syncPagePost(doc);
						refreshCount(doc);
					}
				}).catch(function () {
					orgCombo.setOptions([], { placeholder: '社区加载失败' });
				});
			},
		});

		var mountAfter = function (sel, comboEl) {
			var parent = sel.parentNode;
			if (!parent) return;
			hideLayuiSelect(sel);
			parent.appendChild(comboEl);
		};
		mountAfter(jdSel, baseCombo.el);
		mountAfter(orgSel, orgCombo.el);

		var initBases = readSelectOpts(jdSel);
		baseCombo.setOptions(initBases, { keepValue: jdSel.value || '' });
		if (jdSel.value) {
			var initOrgs = readSelectOpts(orgSel);
			if (initOrgs.length) {
				orgCombo.setOptions(initOrgs, { keepValue: orgSel.value || '' });
			} else if (orgSel.value) {
				orgCombo.setValue(orgSel.value, orgSel.value);
			}
		}

		// 轻同步：防止 Layui 延迟渲染重新把原生下拉显出来，或工作台 #dsh-fill= 写入值时未反映到输入框
		var syncTimer = window.setInterval(function () {
			if (!isDocAlive(doc) || !doc.querySelector || !doc.querySelector('select[name="jd_user_sn"]')) {
				window.clearInterval(syncTimer);
				return;
			}
			hideLayuiSelect(jdSel);
			hideLayuiSelect(orgSel);
			if (jdSel.value && jdSel.value !== baseCombo.getValue()) {
				var latestBases = readSelectOpts(jdSel);
				if (latestBases.length) baseCombo.setOptions(latestBases, { keepValue: jdSel.value });
				else baseCombo.setValue(jdSel.value);
			}
			if (orgSel.value && orgSel.value !== orgCombo.getValue()) {
				var latestOrgs = readSelectOpts(orgSel);
				if (latestOrgs.length) orgCombo.setOptions(latestOrgs, { keepValue: orgSel.value });
				else orgCombo.setValue(orgSel.value);
			}
		}, 500);
		recordWatcher(doc, 'placeComboTimer', syncTimer);
	}

	function mountQuickFillSection(host) {
		if (!host) return;
		ensureQuickFillStyles();
		qfActiveHost = host;
		host.innerHTML = '';

		var expanded = false;
		var metaLoaded = false;

		var badgeEl = qfEl('span', { className: 'dsh-qf-badge', id: 'dsh-qf-badge', css: 'display:none' });
		var toggleBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm', id: 'dsh-qf-toggle', text: '展开' });
		var bar = qfEl('div', { className: 'dsh-qf-bar', id: 'dsh-qf-bar' }, [
			qfEl('div', { className: 'dsh-qf-bar-left' }, [
				qfEl('span', { className: 'dsh-qf-title', text: '快捷填表 & 定时抢号' }),
				qfEl('span', { className: 'dsh-qf-sub', text: '拼音搜索 · 常用钉选 · 空格循环 · 凌晨极速抢号' }),
				badgeEl,
			]),
			toggleBtn,
		]);

		var statusEl = qfEl('div', { className: 'dsh-qf-status', id: 'dsh-qf-status', text: '' });
		var setStatus = function (msg, kind) {
			statusEl.textContent = String(msg || '');
			statusEl.className = 'dsh-qf-status' + (kind === 'err' ? ' is-err' : (kind === 'ok' ? ' is-ok' : ''));
		};

		// 默认岗位（从月报栏迁入此位置，持久化并联动下方本次「面试岗位」）
		var defaultPostSel = qfEl('select', {
			className: 'dsh-input',
			id: 'dsh-hm-post-select',
			title: '打开「新增」表单与快捷填表时默认选中的面试岗位，不影响月报统计范围',
		}, [qfEl('option', { value: '', text: '不选择' })].concat(
			POST_OPTIONS.map(function (p) { return qfEl('option', { value: p, text: p }); })
		));
		defaultPostSel.value = readHomePost();
		var defaultPostWrap = qfEl('div', { className: 'dsh-qf-inline' }, [
			qfEl('span', { css: 'font-size:12px;color:#64748b;font-weight:600', text: '默认岗位：' }),
			defaultPostSel,
		]);

		// 表单控件：基地/社区升级为 2 列网格 + 拼音模糊搜索 + 双钉选 + 空格循环
		var orgCombo = createPlaceCombo({
			doc: document,
			kind: 'org',
			id: 'dsh-qf-org',
			placeholder: '请先选基地（选后默认第1项，空格切换）',
			emptyText: '请先选择基地',
		});
		var loadCommunitiesForSelectedBase = function (jdVal, wantOrgId) {
			var jd = String(jdVal || '').trim();
			if (!jd) {
				orgCombo.setOptions([], { placeholder: '请先选基地' });
				return Promise.resolve([]);
			}
			orgCombo.setOptions([], { placeholder: '加载社区中…' });
			return fetchCommunitiesByBase(jd).then(function (list) {
				orgCombo.setOptions(list, {
					keepValue: wantOrgId || '',
					autoSelectFirst: !wantOrgId,
					placeholder: list.length ? '拼音搜社区，空格循环下一项' : '该基地暂无社区',
				});
				return list;
			}).catch(function (err) {
				orgCombo.setOptions([], { placeholder: '社区加载失败' });
				setStatus('拉取社区失败：' + (err && err.message ? err.message : err), 'err');
				return [];
			});
		};
		var baseCombo = createPlaceCombo({
			doc: document,
			kind: 'base',
			id: 'dsh-qf-base',
			placeholder: '展开后加载基地（拼音搜 / 空格切换）',
			onChange: function (item) {
				loadCommunitiesForSelectedBase(item ? item.value : '', '');
			},
		});

		var wxNameInp = qfEl('input', { type: 'text', className: 'dsh-input', id: 'dsh-qf-wxname', placeholder: '微信名' });
		var wxIdInp = qfEl('input', { type: 'text', className: 'dsh-input', id: 'dsh-qf-wxid', placeholder: '微信号（选填）' });
		var bossInp = qfEl('input', { type: 'text', className: 'dsh-input', id: 'dsh-qf-boss', placeholder: 'BOSS 名称（选填）' });
		var channelSel = qfEl('select', { className: 'dsh-input', id: 'dsh-qf-channel' }, [
			qfEl('option', { value: '1', text: '外宣BOSS直聘' }),
			qfEl('option', { value: '2', text: '外宣58同城' }),
			qfEl('option', { value: '6', text: '外宣直播邀约' }),
			qfEl('option', { value: '7', text: '外宣本土平台' }),
			qfEl('option', { value: '9', text: '外宣内推' }),
			qfEl('option', { value: '8', text: '外宣其他' }),
		]);
		channelSel.value = FIXED.channel || '1';
		var postSel = qfEl('select', { className: 'dsh-input', id: 'dsh-qf-post' }, [qfEl('option', { value: '', text: '不选择' })].concat(
			POST_OPTIONS.map(function (p) { return qfEl('option', { value: p, text: p }); })
		));
		postSel.value = defaultPostSel.value;

		defaultPostSel.addEventListener('change', function () {
			var nextPost = saveHomePost(defaultPostSel.value);
			defaultPostSel.value = nextPost;
			postSel.value = nextPost;
			if (typeof dashState === 'object' && dashState) dashState.post = nextPost;
			setStatus('默认岗位已更新为：' + (nextPost || '不选择') + '（已同步至下方「面试岗位」）', 'ok');
		});

		var genderSel = qfEl('select', { className: 'dsh-input', id: 'dsh-qf-gender' }, [
			qfEl('option', { value: '男', text: '男' }),
			qfEl('option', { value: '女', text: '女' }),
		]);
		genderSel.value = FIXED.gender || '男';

		var dateModeSel = qfEl('select', { className: 'dsh-input', id: 'dsh-qf-datemode' }, [
			qfEl('option', { value: 'auto', text: '自动选最近空档' }),
			qfEl('option', { value: 'fixed', text: '指定预约日期' }),
		]);
		var targetDateInp = qfEl('input', {
			type: 'date',
			className: 'dsh-input',
			id: 'dsh-qf-targetdate',
			value: isoOf(new Date(Date.now() + 86400000)),
			css: 'display:none',
		});
		dateModeSel.addEventListener('change', function () {
			targetDateInp.style.display = dateModeSel.value === 'fixed' ? '' : 'none';
		});

		// 定时抢号时间设置
		var runAtInp = qfEl('input', {
			type: 'datetime-local',
			step: '1',
			className: 'dsh-input',
			id: 'dsh-qf-runat',
			value: qfFormatDateTimeLocal(qfNextMidnightTs(0)),
			css: 'width:186px',
		});
		var quickMidnightBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm', text: '明晨 00:00:00' });
		quickMidnightBtn.addEventListener('click', function () { runAtInp.value = qfFormatDateTimeLocal(qfNextMidnightTs(0)); });

		var fillNowBtn = qfEl('button', { type: 'button', className: 'dsh-btn primary', id: 'dsh-qf-fill-now', text: '立即一键填表' });
		var addQueueBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-qf-btn-amber', id: 'dsh-qf-add-queue', text: '加入定时抢号队列' });
		var clearFormBtn = qfEl('button', { type: 'button', className: 'dsh-btn', text: '清空联系人' });

		var queueListEl = qfEl('div', { className: 'dsh-qf-list', id: 'dsh-qf-queue-list' });
		var clearDoneBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm', text: '清理已完成' });
		var queueWrap = qfEl('div', { className: 'dsh-qf-queue', id: 'dsh-qf-queue-wrap' }, [
			qfEl('div', { className: 'dsh-qf-queue-hd' }, [
				qfEl('span', { id: 'dsh-qf-queue-title', text: '定时抢号队列' }),
				clearDoneBtn,
			]),
			queueListEl,
		]);

		var fillSelectOptions = function (sel, items, placeholder, keepValue) {
			var want = keepValue != null ? String(keepValue) : String(sel.value || '');
			sel.innerHTML = '';
			if (placeholder != null) sel.appendChild(qfEl('option', { value: '', text: placeholder }));
			(items || []).forEach(function (it) {
				sel.appendChild(qfEl('option', { value: it.value, text: it.label }));
			});
			if (want) {
				var exists = (items || []).some(function (it) { return it.value === want; });
				if (exists) sel.value = want;
			}
		};

		var ensureMetaLoaded = function () {
			if (metaLoaded && qfFormMeta) return Promise.resolve(qfFormMeta);
			setStatus('正在同步站点基地与表单选项…');
			return fetchPostFormMeta().then(function (meta) {
				metaLoaded = true;
				baseCombo.setOptions(meta.bases, {
					keepValue: baseCombo.getValue(),
					placeholder: '拼音/汉字搜基地，空格切换',
				});
				if (meta.channels && meta.channels.length) fillSelectOptions(channelSel, meta.channels, null, channelSel.value || FIXED.channel || '1');
				if (meta.posts && meta.posts.length) {
					fillSelectOptions(defaultPostSel, meta.posts, '不选择', readHomePost());
					fillSelectOptions(postSel, meta.posts, '不选择', postSel.value || defaultPostSel.value);
				}
				if (meta.genders && meta.genders.length) fillSelectOptions(genderSel, meta.genders, null, genderSel.value || FIXED.gender || '男');
				setStatus('已同步站点最新基地（' + meta.bases.length + ' 个）', 'ok');
				return meta;
			}).catch(function (err) {
				setStatus('加载基地列表失败：' + (err && err.message ? err.message : err), 'err');
				return null;
			});
		};

		var collectDraft = function () {
			return normalizeQuickFillDraft({
				jd_user_sn: baseCombo.getValue(),
				organize_id: orgCombo.getValue(),
				baseName: baseCombo.getLabel(),
				communityName: orgCombo.getLabel(),
				zp_channel: channelSel.value,
				post: postSel.value,
				gender: genderSel.value,
				wechat_username: wxNameInp.value,
				wechat_user_id: wxIdInp.value,
				boss_username: bossInp.value,
				dateMode: dateModeSel.value,
				targetDate: targetDateInp.value,
			}, { zp_channel: FIXED.channel || '1', post: defaultPostSel.value, gender: FIXED.gender || '男' });
		};

		clearFormBtn.addEventListener('click', function () {
			wxNameInp.value = '';
			wxIdInp.value = '';
			bossInp.value = '';
			setStatus('已清空联系人栏位');
		});

		fillNowBtn.addEventListener('click', function () {
			var checked = collectDraft();
			if (!checked.ok) {
				setStatus(checked.error, 'err');
				return;
			}
			var d = checked.draft;
			setStatus('正在查询空档并打开「新增」表单…');
			fillDraftInForm(qfDraftToFillPayload(d), { base: d.baseName, community: d.communityName }, {
				dateMode: d.dateMode,
				targetDate: d.targetDate,
			});
		});

		addQueueBtn.addEventListener('click', function () {
			var checked = collectDraft();
			if (!checked.ok) {
				setStatus(checked.error, 'err');
				return;
			}
			var rawTs = Date.parse(String(runAtInp.value || '').trim());
			if (!Number.isFinite(rawTs)) {
				setStatus('请选择有效的定时触发时间', 'err');
				return;
			}
			if (rawTs <= Date.now() + 3000) {
				setStatus('定时触发时间必须晚于当前时间至少 3 秒', 'err');
				return;
			}
			var d = checked.draft;
			qfShowConfirmModal(d, rawTs, function () {
				var list = qfReadQueue();
				var item = {
					id: 'qf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
					draft: d,
					runAtTs: rawTs,
					status: 'pending',
					resultSlot: '',
					numberCode: '',
					error: '',
					createdAt: Date.now(),
					executedAt: 0,
				};
				list.push(item);
				qfSaveQueue(list);
				setStatus('已加入定时抢号队列（' + qfFormatReadableTime(rawTs) + '）：' + (d.communityName || d.organize_id), 'ok');
				wxNameInp.value = '';
				wxIdInp.value = '';
				bossInp.value = '';
			});
		});

		clearDoneBtn.addEventListener('click', function () {
			var list = qfReadQueue().filter(function (t) {
				return t && (t.status === 'pending' || t.status === 'running');
			});
			qfSaveQueue(list);
		});

		var renderQueue = function () {
			var list = qfReadQueue();
			var nowTs = Date.now();
			var summary = summarizeScheduleQueue(list, nowTs);
			if (summary.runningCount > 0) {
				badgeEl.style.display = '';
				badgeEl.className = 'dsh-qf-badge is-running';
				badgeEl.textContent = '抢号执行中 ' + summary.runningCount + ' 条';
			} else if (summary.pendingCount > 0) {
				badgeEl.style.display = '';
				badgeEl.className = 'dsh-qf-badge';
				badgeEl.textContent = '定时中 ' + summary.pendingCount + ' 条 · 距下次 ' + formatCountdown(summary.nextDelayMs);
			} else if (summary.failedCount > 0 || summary.expiredCount > 0) {
				badgeEl.style.display = '';
				badgeEl.className = 'dsh-qf-badge is-warn';
				badgeEl.textContent = '已完成 ' + summary.successCount + ' / 异常 ' + (summary.failedCount + summary.expiredCount);
			} else if (summary.successCount > 0) {
				badgeEl.style.display = '';
				badgeEl.className = 'dsh-qf-badge is-running';
				badgeEl.textContent = '抢号成功 ' + summary.successCount + ' 条';
			} else {
				badgeEl.style.display = 'none';
			}

			var titleEl = byId(document, 'dsh-qf-queue-title');
			if (titleEl) {
				titleEl.textContent = '定时抢号队列（待执行 ' + summary.pendingCount + ' · 成功 ' + summary.successCount
					+ (summary.failedCount + summary.expiredCount > 0 ? (' · 异常 ' + (summary.failedCount + summary.expiredCount)) : '') + '）';
			}
			queueWrap.style.display = list.length ? '' : 'none';
			queueListEl.innerHTML = '';
			var ordered = list.slice().sort(function (a, b) {
				var rank = function (s) { return s === 'running' ? 0 : (s === 'pending' ? 1 : 2); };
				var ra = rank(a.status), rb = rank(b.status);
				if (ra !== rb) return ra - rb;
				return Number(a.runAtTs || 0) - Number(b.runAtTs || 0);
			});
			ordered.forEach(function (item) {
				var d = item.draft || {};
				var cls = 'dsh-qf-item' + (item.status ? (' is-' + item.status) : '');
				var titleTxt = (d.baseName || d.jd_user_sn) + ' / ' + (d.communityName || d.organize_id)
					+ ' · ' + qfDraftContactLabel(d)
					+ (d.dateMode === 'fixed' ? (' [指定 ' + d.targetDate + ']') : ' [自动空档]');
				var metaTxt = '';
				if (item.status === 'pending') {
					metaTxt = '预定 ' + qfFormatReadableTime(item.runAtTs) + ' · 倒计时 ' + formatCountdown(item.runAtTs - nowTs);
				} else if (item.status === 'running') {
					metaTxt = item.runningNote || '正在查空档并提交…';
				} else if (item.status === 'success') {
					var retryTag = Number(item.retryCount) > 0 ? ('（冲突换档 ' + item.retryCount + ' 次）') : '';
					var numTag = item.numberCode
						? (' · 序号 ' + item.numberCode)
						: (item.lookupPending ? ' · 序号回查中…' : '（序号待列表刷新）');
					metaTxt = '✓ 抢号成功：' + (item.resultSlot || '—') + retryTag + numTag;
				} else if (item.status === 'expired') {
					metaTxt = '⏱ 已过期：' + (item.error || '错过预定时间');
				} else {
					metaTxt = '✕ 失败：' + (item.error || '未知原因');
				}

				var ops = [];
				if (item.status === 'success' && item.numberCode) {
					var copyBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm accent', text: '复制序号' });
					copyBtn.addEventListener('click', function () {
						var shortNum = formatNumberCopyText({ number_code: item.numberCode }, 'only') || item.numberCode;
						copyTextFallback(shortNum);
						copyBtn.textContent = '已复制';
						window.setTimeout(function () { copyBtn.textContent = '复制序号'; }, 1500);
					});
					ops.push(copyBtn);
				}
				if (item.status === 'pending' || item.status === 'failed' || item.status === 'expired') {
					var manualBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm', text: '手动填表' });
					manualBtn.addEventListener('click', function () {
						fillDraftInForm(qfDraftToFillPayload(d), { base: d.baseName, community: d.communityName }, {
							dateMode: d.dateMode || 'auto',
							targetDate: d.targetDate || '',
						});
					});
					ops.push(manualBtn);
				}
				if (item.status !== 'running') {
					var delBtn = qfEl('button', { type: 'button', className: 'dsh-btn dsh-btn-sm', text: item.status === 'pending' ? '取消' : '删除' });
					delBtn.addEventListener('click', function () {
						var next = qfReadQueue().filter(function (x) { return x && x.id !== item.id; });
						qfSaveQueue(next);
					});
					ops.push(delBtn);
				}

				queueListEl.appendChild(qfEl('div', { className: cls }, [
					qfEl('div', { className: 'dsh-qf-item-main' }, [
						qfEl('div', { className: 'dsh-qf-item-title', text: titleTxt }),
						qfEl('div', { className: 'dsh-qf-item-meta', text: metaTxt }),
					]),
					qfEl('div', { className: 'dsh-qf-item-ops' }, ops),
				]));
			});
		};

		var body = qfEl('div', { className: 'dsh-qf-body is-collapsed', id: 'dsh-qf-body' }, [
			qfEl('div', { className: 'dsh-qf-row', css: 'margin-top:0;margin-bottom:8px' }, [
				statusEl,
				defaultPostWrap,
			]),
			qfEl('div', { className: 'dsh-qf-grid' }, [
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '基地 *' }), baseCombo.el]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '社区 *' }), orgCombo.el]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '微信名' }), wxNameInp]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '微信号' }), wxIdInp]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: 'BOSS 名称' }), bossInp]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '招聘渠道' }), channelSel]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '面试岗位' }), postSel]),
				qfEl('div', { className: 'dsh-qf-field' }, [qfEl('label', { text: '性别' }), genderSel]),
				qfEl('div', { className: 'dsh-qf-field' }, [
					qfEl('label', { text: '预约日期策略' }),
					qfEl('div', { className: 'dsh-qf-inline' }, [dateModeSel, targetDateInp]),
				]),
			]),
			qfEl('div', { className: 'dsh-qf-row' }, [
				qfEl('div', { className: 'dsh-qf-inline' }, [
					qfEl('span', { css: 'font-size:11px;color:#64748b;font-weight:600', text: '抢号时间：' }),
					runAtInp,
					quickMidnightBtn,
				]),
				qfEl('div', { className: 'dsh-qf-inline' }, [
					clearFormBtn,
					addQueueBtn,
					fillNowBtn,
				]),
			]),
			queueWrap,
		]);

		var toggleExpand = function () {
			expanded = !expanded;
			setClassFlag(body, 'is-collapsed', !expanded);
			toggleBtn.textContent = expanded ? '收起' : '展开';
			if (expanded) {
				ensureMetaLoaded();
				renderQueue();
			}
			window.setTimeout(function () { drawDashboardChart(); }, 40);
		};
		bar.addEventListener('click', function (ev) {
			if (ev && ev.target === toggleBtn) return;
			toggleExpand();
		});
		toggleBtn.addEventListener('click', toggleExpand);

		var sec = qfEl('div', { className: 'dsh-sec dsh-qf-sec', id: 'dsh-hm-quickfill-sec' }, [bar, body]);
		host.appendChild(sec);

		qfActiveRenderers = [renderQueue];
		renderQueue();
		qfStartScheduler();
	}
	/* ==================================================================
	 * 09 batch —— 对外提供：setupMultiSelectHooks（多选到场 / 撤销到场）
	 * ================================================================== */

	var multiState = {
		running: false,
	};

	function tableMainRows() {
		var rows = [];
		try {
			if (document.querySelectorAll) {
				rows = Array.prototype.slice.call(document.querySelectorAll('.layui-table-body tbody tr'));
				if (!rows.length) rows = Array.prototype.slice.call(document.querySelectorAll('.layui-table-main tbody tr'));
				if (!rows.length) rows = Array.prototype.slice.call(document.querySelectorAll('table tbody tr'));
			}
		} catch (error) { rows = []; }
		return rows;
	}

	function allTableRowsForKey(key) {
		var out = [];
		try {
			if (!document.querySelectorAll) return out;
			var all = document.querySelectorAll('tbody tr');
			for (var i = 0; i < all.length; i += 1) {
				var tr = all[i];
				var k = tr.getAttribute ? tr.getAttribute('data-index') : null;
				if (k != null && String(k) === String(key)) out.push(tr);
			}
			if (!out.length) {
				var main = tableMainRows();
				var idx = Number(key);
				if (Number.isFinite(idx) && main[idx]) out.push(main[idx]);
			}
		} catch (error) { /* ignore */ }
		return out;
	}

	function rowKeyOf(tr, fallbackIdx) {
		if (!tr) return '';
		var idxAttr = tr.getAttribute ? tr.getAttribute('data-index') : null;
		if (idxAttr != null && idxAttr !== '') return String(idxAttr);
		return typeof fallbackIdx === 'number' ? String(fallbackIdx) : '';
	}

	function highlightedRowKeys() {
		var rows = tableMainRows();
		var keys = [];
		var seen = {};
		for (var i = 0; i < rows.length; i += 1) {
			var tr = rows[i];
			if (String(tr.className || '').indexOf('list-row-selected') < 0) continue;
			var k = rowKeyOf(tr, i);
			if (k !== '' && !seen[k]) {
				seen[k] = true;
				keys.push(k);
			}
		}
		return keys;
	}

	function btnTextOf(el) {
		return String(el && el.textContent || '').replace(/[\uE000-\uF8FF\s]+/g, '').trim();
	}

	function isInsideFixed(el) {
		var cur = el;
		while (cur && cur !== document.body) {
			if (cur.className && String(cur.className).indexOf('layui-table-fixed') >= 0) return true;
			cur = cur.parentElement || cur.parent;
		}
		return false;
	}

	function matchAttendAction(target) {
		var el = target && target.nodeType === 1 ? target : (target && target.parentElement);
		while (el && el !== document.body) {
			var tag = String(el.tagName || '').toLowerCase();
			var isBtnLike = tag === 'a' || tag === 'button'
				|| (el.getAttribute && (el.getAttribute('lay-event') || el.getAttribute('onclick')))
				|| String(el.className || '').indexOf('layui-btn') >= 0;
			if (isBtnLike) {
				var txt = btnTextOf(el);
				if (txt === '到场' || txt === '撤销到场') return { el: el, text: txt };
				return null;
			}
			el = el.parentElement || el.parent;
		}
		return null;
	}

	function findActionBtnInRow(tr, actionText) {
		if (!tr || !tr.querySelectorAll) return null;
		var cands = tr.querySelectorAll('a, button, [lay-event], span');
		for (var i = 0; i < cands.length; i += 1) {
			if (btnTextOf(cands[i]) === actionText) return cands[i];
		}
		return null;
	}

	function batchBridgeNode() {
		return document.documentElement || document.body;
	}

	function clearBatchCapture() {
		try {
			var node = batchBridgeNode();
			if (node && node.removeAttribute) node.removeAttribute('data-dsh-batch-cap');
		} catch (error) { /* ignore */ }
		runInPage('window.__dshBatchCaptured=null;');
	}

	function installBatchInterceptor() {
		installPageNetHook();
		return runInPage('(function(){'
			+ 'if(window.__dshBatchInstalled)return;window.__dshBatchInstalled=true;'
			+ 'window.__dshBatchMode=false;window.__dshBatchCaptured=null;'
			+ 'var origWinConfirm=window.confirm;'
			+ 'window.confirm=function(){if(window.__dshBatchMode)return true;return origWinConfirm?origWinConfirm.apply(this,arguments):true;};'
			+ 'function hookLayer(ly){'
			+ '  try{if(!ly||typeof ly.confirm!=="function"||ly.__dshHooked)return;ly.__dshHooked=true;'
			+ '  var origC=ly.confirm;'
			+ '  ly.confirm=function(msg,opts,yes){'
			+ '    if(window.__dshBatchMode){var cb=typeof opts==="function"?opts:yes;if(typeof cb==="function")cb(0);return 0;}'
			+ '    return origC.apply(this,arguments);'
			+ '  };}catch(e){}'
			+ '}'
			+ 'hookLayer(window.layer);'
			+ 'try{if(window.layui)hookLayer(window.layui.layer);}catch(e){}'
			+ 'try{if(window.parent&&window.parent!==window)hookLayer(window.parent.layer);}catch(e){}'
			+ 'try{if(window.top&&window.top!==window)hookLayer(window.top.layer);}catch(e){}'
			+ '})();');
	}

	function triggerRowBtnInPage(btn) {
		if (!btn) return false;
		try {
			if (btn.setAttribute) btn.setAttribute('data-dsh-batch-target', '1');
			runInPage('(function(){try{var b=document.querySelector("[data-dsh-batch-target=\\"1\\"]");if(b){b.removeAttribute("data-dsh-batch-target");b.click();}}catch(e){}})();');
			if (btn.getAttribute && btn.getAttribute('data-dsh-batch-target') === '1') {
				if (btn.removeAttribute) btn.removeAttribute('data-dsh-batch-target');
				if (typeof btn.click === 'function') btn.click();
			}
			return true;
		} catch (error) {
			try { if (typeof btn.click === 'function') btn.click(); return true; } catch (e2) { return false; }
		}
	}

	function waitCapturedReq(triesLeft) {
		try {
			var node = batchBridgeNode();
			var raw = node && node.getAttribute ? node.getAttribute('data-dsh-batch-cap') : '';
			if (raw) {
				if (node.removeAttribute) node.removeAttribute('data-dsh-batch-cap');
				return Promise.resolve(JSON.parse(raw));
			}
		} catch (error) { /* ignore */ }
		var w = pageWindow();
		if (w && w.__dshBatchCaptured) {
			var cap = w.__dshBatchCaptured;
			w.__dshBatchCaptured = null;
			return Promise.resolve(cap);
		}
		if (triesLeft <= 0) return Promise.resolve(null);
		return new Promise(function (resolve) {
			window.setTimeout(function () {
				waitCapturedReq(triesLeft - 1).then(resolve);
			}, 40);
		});
	}

	function readTableCacheRows() {
		var w = pageWindow();
		try {
			if (w && w.layui && w.layui.table && w.layui.table.cache) {
				var c = w.layui.table.cache;
				if (Array.isArray(c.data_list_PageList)) return c.data_list_PageList;
				var ks = Object.keys(c);
				for (var i = 0; i < ks.length; i += 1) {
					if (Array.isArray(c[ks[i]]) && c[ks[i]].length) return c[ks[i]];
				}
			}
		} catch (error) { /* fallback to runInPage */ }
		var node = batchBridgeNode();
		if (node && node.removeAttribute) {
			try { node.removeAttribute('data-dsh-table-cache'); } catch (e) { /* ignore */ }
		}
		runInPage('(function(){try{'
			+ 'if(typeof layui==="undefined"||!layui||!layui.table||!layui.table.cache)return;'
			+ 'var c=layui.table.cache,rows=Array.isArray(c.data_list_PageList)?c.data_list_PageList:null;'
			+ 'if(!rows){var ks=Object.keys(c);for(var i=0;i<ks.length;i+=1){if(Array.isArray(c[ks[i]])&&c[ks[i]].length){rows=c[ks[i]];break;}}}'
			+ 'if(rows){var n=document.documentElement||document.body;if(n&&n.setAttribute)n.setAttribute("data-dsh-table-cache",JSON.stringify(rows));}'
			+ '}catch(e){}})();');
		try {
			var raw = node && node.getAttribute ? node.getAttribute('data-dsh-table-cache') : '';
			if (node && node.removeAttribute) node.removeAttribute('data-dsh-table-cache');
			if (raw) {
				var parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) return parsed;
			}
		} catch (error) { /* ignore */ }
		return null;
	}

	function directActionRequest(target, cacheRows) {
		var btn = target && target.btn;
		var key = target && target.key;
		if (!btn || !btn.getAttribute || !Array.isArray(cacheRows)) return null;
		var syn = btn.getAttribute('synDataSource') || btn.getAttribute('syndatasource') || '';
		if (!syn) return null;
		var idx = Number(key);
		var rowData = Number.isFinite(idx) ? cacheRows[idx] : null;
		if (!rowData || typeof rowData !== 'object') return null;
		var paramsAttr = btn.getAttribute('action-parameters') || 'id';
		var attachAttr = btn.getAttribute('attach-json') || '';
		var payload = buildActionPayload(rowData, paramsAttr, attachAttr);
		var synParam = syn.indexOf('%') >= 0 ? syn : encodeURIComponent(syn);
		return {
			method: 'POST',
			url: toAbsUrl('/Basic/ComponentAction/Post?req.synDataSource=' + synParam),
			headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
			body: 'req.data_json=' + encodeURIComponent(JSON.stringify(payload)),
		};
	}

	function refreshAfterBatch() {
		try {
			var searchBtn = document.querySelector && document.querySelector('#search_form_PageList #search_btn_PageList');
			if (searchBtn && typeof searchBtn.click === 'function') {
				searchBtn.click();
				return;
			}
			var pagerBtn = document.querySelector && document.querySelector('.layui-laypage-btn');
			if (pagerBtn && typeof pagerBtn.click === 'function') {
				pagerBtn.click();
				return;
			}
		} catch (error) { /* ignore */ }
		var ran = runInPage('(function(){try{'
			+ 'if(typeof layui!=="undefined"&&layui&&layui.table&&layui.table.reload){'
			+ 'var tbl=document.querySelector("table[lay-filter],table[id]");'
			+ 'var tid=tbl&&(tbl.getAttribute("lay-filter")||tbl.id);'
			+ 'if(tid){layui.table.reload(tid);return;}}'
			+ '}catch(e){}try{window.location.reload();}catch(e2){}})();');
		if (!ran) {
			try { window.location.reload(); } catch (error) { /* ignore */ }
		}
	}

	function runBatchAttend(targets, actionText) {
		multiState.running = true;
		var cacheRows = readTableCacheRows();
		var directReqs = [];
		var hasFallback = false;
		for (var t = 0; t < targets.length; t += 1) {
			var req0 = directActionRequest(targets[t], cacheRows);
			directReqs.push(req0);
			if (!req0) hasFallback = true;
		}
		if (hasFallback) {
			installBatchInterceptor();
			clearBatchCapture();
		}

		var okCount = 0;
		var failCount = 0;
		var failReasons = [];
		var finish = function () {
			if (hasFallback) {
				clearBatchCapture();
				runInPage('window.__dshBatchMode=false;try{if(window.layer&&layer.closeAll)layer.closeAll("loading");}catch(e){}try{if(window.parent&&parent.layer&&parent.layer.closeAll)parent.layer.closeAll("loading");}catch(e){}');
			}
			multiState.running = false;
			if (okCount > 0) clearListRowHighlights();
			var msg = '批量「' + actionText + '」完成：成功 ' + okCount + ' 条'
				+ (failCount ? ('，失败 ' + failCount + ' 条（' + (failReasons[0] || '请查看控制台') + '）') : '');
			toast(msg, failCount > 0 && okCount === 0);
			if (okCount > 0) {
				window.setTimeout(refreshAfterBatch, 350);
			}
		};
		var step = function (idx) {
			if (idx >= targets.length) {
				finish();
				return Promise.resolve();
			}
			toast('正在批量「' + actionText + '」(' + (idx + 1) + '/' + targets.length + ')…');
			var directReq = directReqs[idx];
			var reqPromise;
			if (directReq) {
				reqPromise = Promise.resolve(directReq);
			} else {
				clearBatchCapture();
				runInPage('window.__dshBatchMode=true;');
				triggerRowBtnInPage(targets[idx].btn);
				reqPromise = waitCapturedReq(30).then(function (captured) {
					// 捕获完成后立刻关闭拦截标志，避免影响页面或后续请求
					runInPage('window.__dshBatchMode=false;');
					return captured;
				});
			}
			return reqPromise.then(function (req) {
				if (!req || !req.url) {
					failCount += 1;
					failReasons.push('未捕获到接口请求');
					return step(idx + 1);
				}
				var method = String(req.method || 'POST').toUpperCase();
				var fetchOpts = {
					method: method,
					credentials: 'same-origin',
					headers: req.headers || {},
				};
				if (method !== 'GET' && method !== 'HEAD' && req.body !== undefined) {
					fetchOpts.body = req.body;
				}
				return siteFetch(req.url, fetchOpts).then(function (r) {
					if (r && r.ok === false) throw new Error('HTTP ' + r.status);
					return r.text();
				}).then(function (txt) {
					try {
						var j = JSON.parse(txt);
						if (j && j.code != null && Number(j.code) !== 0) {
							failCount += 1;
							failReasons.push(String(j.msg || ('code=' + j.code)));
						} else {
							okCount += 1;
						}
					} catch (e) {
						okCount += 1;
					}
					return step(idx + 1);
				}).catch(function (err) {
					failCount += 1;
					failReasons.push(String(err && err.message || err || '请求异常'));
					return step(idx + 1);
				});
			}).catch(function (err) {
				failCount += 1;
				failReasons.push(String(err && err.message || err || '执行异常'));
				return step(idx + 1);
			});
		};
		return Promise.resolve().then(function () { return step(0); }).catch(function (err) {
			failCount += 1;
			failReasons.push(String(err && err.message || err || '批量异常'));
			finish();
		});
	}

	function triggerBatchActionForKeys(keys, actionText, preferFixed) {
		if (multiState.running) {
			toast('正在批量提交中，请稍候…', true);
			return;
		}
		if (!keys || !keys.length) return;
		var targets = [];
		for (var i = 0; i < keys.length; i += 1) {
			var trs = allTableRowsForKey(keys[i]).slice();
			trs.sort(function (a, b) {
				var af = isInsideFixed(a) ? 0 : 1;
				var bf = isInsideFixed(b) ? 0 : 1;
				return preferFixed ? (af - bf) : (bf - af);
			});
			var btn = null;
			for (var j = 0; j < trs.length; j += 1) {
				btn = findActionBtnInRow(trs[j], actionText);
				if (btn) break;
			}
			if (btn) targets.push({ btn: btn, key: keys[i] });
		}
		if (!targets.length) {
			toast('已标蓝条目中没有可「' + actionText + '」的按钮', true);
			return;
		}
		runBatchAttend(targets, actionText);
	}

	function setupMultiSelectHooks() {
		if (document.__dshMultiHooked) return;
		document.__dshMultiHooked = true;

		// 捕获阶段拦截：当存在 2 条及以上标蓝行（list-row-selected）时，点任一行的「到场 / 撤销到场」即批量执行所有标蓝行
		document.addEventListener('click', function (event) {
			if (multiState.running || !event) return;
			var keys = highlightedRowKeys();
			if (keys.length < 2) return;
			var hit = matchAttendAction(event.target);
			if (!hit) return;
			if (event.preventDefault) event.preventDefault();
			if (event.stopPropagation) event.stopPropagation();
			if (event.stopImmediatePropagation) event.stopImmediatePropagation();
			triggerBatchActionForKeys(keys, hit.text, isInsideFixed(hit.el));
		}, true);
	}

	/**
	 * 现场诊断：`__dshWxDiag()` —— 一条命令把关键状态打到控制台。
	 */
	function diag() {
		var lines = [];
		lines.push('[邀约助手] v' + VERSION + '（二合一）');
		var strip = tabStrip();
		lines.push('页签条：' + (strip ? '有' : '没有') + '　页签数：' + tabCount()
			+ '　「＋」：' + (strip && strip.querySelector('.dsh-dup-tab') ? '已挂上' : '没挂上')
			+ '　「仪表盘」：' + (byId(document, 'dsh-home-root') ? '已挂载' : (byId(document, 'dsh-wx-home-pill') ? '按钮入口' : '未见')));
		var w = pageWindow();
		lines.push('沙箱隔离：' + (w && w.layui ? '否（直连页面）' : '是/未见 layui（靠 runInDoc 桥接）')
			+ '　layui.index：' + (w && w.layui && w.layui.index ? '有' : '没有')
			+ '　win_pop_iframe：' + (w && typeof w.win_pop_iframe === 'function' ? '有' : '没有'));
		var doc = formDoc();
		lines.push('「新增」表单：' + (doc ? (doc === document ? '在顶层' : '在 iframe 里') : '没找到')
			+ (doc && isClaimed(doc) ? '（工作台接管）' : ''));
		if (lastStats) lines.push('最后一次填的结果：写了 ' + lastStats.written + ' 栏，这一页上没有的：' + JSON.stringify(lastStats.missing));
		lines.push('默认填表岗位：' + (readHomePost() || '（不选择）') + '（新增时基地/社区留白）');
		var text = lines.join('\n');
		console.log(text);
		return text;
	}

	/* ==================================================================
	 * 10 boot —— 对外提供：diag(__dshWxDiag) · mountUiSafe · 快捷键 · message
	 * ================================================================== */

	function mountUiSafe() {
		try {
			var mounted = mountTabs();
			if (!mounted) {
				var path = currentPath();
				if (path.indexOf('Yaoyue/List') < 0) return path !== '/Home/Main';
				mountStandalonePill();
				var standalone = isTopFrame() && !tabStrip();
				var tbDone = beautifyListToolbar(standalone);
				setupListEnhancements();
				if (tbDone && (!standalone || byId(document, 'dsh-wx-standalone-bar'))) return true;
			}
			return mounted;
		} catch (error) {
			console.log('[邀约助手] 界面按钮没挂上：' + error);
			return false;
		}
	}

	function scheduleMount() {
		if (mountUiSafe()) return;
		var tries = 0;
		var timer = window.setInterval(function () {
			tries += 1;
			if (mountUiSafe() || tries >= 30) window.clearInterval(timer);
		}, 600);
	}

	function isEditableShortcutTarget(el) {
		if (!el) return false;
		var tag = String(el.tagName || '').toLowerCase();
		if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
		return Boolean(el.isContentEditable);
	}

	function openDashboardByShortcut() {
		if (tabStrip()) {
			var hBtn = byId(document, 'dsh-header-home-btn');
			if (hBtn && typeof hBtn.click === 'function') { hBtn.click(); return; }
			var hdr = tabHeader();
			var lis = hdr ? hdr.querySelectorAll('li') : [];
			for (var i = 0; i < lis.length; i += 1) {
				if (isHomeTabLi(lis[i]) && typeof lis[i].click === 'function') { lis[i].click(); return; }
			}
			return;
		}
		if (!isTopFrame()) {
			try {
				if (window.top && typeof window.top.postMessage === 'function') {
					window.top.postMessage('__dsh_wx_msg__:{"type":"dsh-wx-open-home"}', '*');
					return;
				}
			} catch (e) { /* fallback */ }
		}
		var modal = byId(document, 'dsh-home-modal');
		if (modal && modal.style && modal.style.display !== 'none') {
			modal.remove();
			return;
		}
		openHomeModal();
	}

	function findActiveListIframe() {
		var body = byId(document, 'LAY_app_body');
		var activePane = body && body.querySelector ? body.querySelector('.layadmin-tabsbody-item.layui-show') : null;
		if (!activePane || !activePane.querySelector) return null;
		if (activePane.getAttribute && activePane.getAttribute('data-dsh-home') === '1') {
			var splitWrap = byId(document, 'dsh-home-split');
			if (splitWrap && String(splitWrap.className || '').indexOf('is-single') >= 0) return null;
			var splitIframe = byId(document, 'dsh-home-split-iframe');
			return splitIframe && splitIframe.getAttribute && splitIframe.getAttribute('src') ? splitIframe : null;
		}
		var ifr = activePane.querySelector('iframe');
		var src = ifr && ifr.getAttribute ? String(ifr.getAttribute('src') || '') : '';
		return src.indexOf('Yaoyue/List') >= 0 ? ifr : null;
	}

	function dispatchListShortcut(action) {
		if (byId(document, 'search_form_PageList')) {
			return triggerListShortcutAction(action);
		}
		if (!tabStrip()) return false;
		if (document.querySelector && document.querySelector('.layui-layer')) return false;
		var modal = byId(document, 'dsh-home-modal');
		if (modal && modal.style && modal.style.display !== 'none') return false;
		var wxPanel = byId(document, 'dsh-wx-panel');
		if (wxPanel && wxPanel.style && wxPanel.style.display !== 'none') return false;
		var ifr = findActiveListIframe();
		if (!ifr || !ifr.contentWindow || typeof ifr.contentWindow.postMessage !== 'function') return false;
		try {
			ifr.contentWindow.postMessage('__dsh_wx_msg__:' + JSON.stringify({ type: 'dsh-wx-list-action', action: action }), '*');
			return true;
		} catch (e) {
			return false;
		}
	}

	function bindShortcut() {
		document.addEventListener('keydown', function (event) {
			if (!event) return;
			var isV = event.code === 'KeyV' || String(event.key || '').toLowerCase() === 'v';
			if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && isV) {
				if (event.preventDefault) event.preventDefault();
				if (event.stopPropagation) event.stopPropagation();
				panel();
				return;
			}
			var isP = event.code === 'KeyP' || String(event.key || '').toLowerCase() === 'p';
			if (isP && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
				if (isEditableShortcutTarget(event.target) || isEditableShortcutTarget(document.activeElement)) return;
				if (event.preventDefault) event.preventDefault();
				if (event.stopPropagation) event.stopPropagation();
				openDashboardByShortcut();
				return;
			}
			if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
			var isEnter = event.key === 'Enter' || event.keyCode === 13;
			var isN = event.code === 'KeyN' || String(event.key || '').toLowerCase() === 'n';
			if (!isEnter && !isN) return;
			if (isEditableShortcutTarget(event.target) || isEditableShortcutTarget(document.activeElement)) return;
			if (isEnter) {
				var tTag = event.target && event.target.tagName ? String(event.target.tagName).toLowerCase() : '';
				var aTag = document.activeElement && document.activeElement.tagName ? String(document.activeElement.tagName).toLowerCase() : '';
				if (tTag === 'button' || tTag === 'a' || aTag === 'button' || aTag === 'a') return;
			}
			if (dispatchListShortcut(isEnter ? 'search' : 'add')) {
				if (event.preventDefault) event.preventDefault();
				if (event.stopPropagation) event.stopPropagation();
			}
		});
	}

	try { pageWindow().__dshWxDiag = diag; } catch (error) { /* 挂不上就算了 */ }

	window.addEventListener('hashchange', begin);
	window.addEventListener('focus', begin);
	window.addEventListener('message', function (event) {
		var curOrigin = typeof location !== 'undefined' && location && location.origin ? location.origin : '';
		if (curOrigin && (!event || event.origin !== curOrigin)) return;
		var raw = event && event.data;
		if (typeof raw === 'string' && raw.indexOf('__dsh_wx_msg__:') === 0) {
			try {
				var msg = JSON.parse(raw.slice('__dsh_wx_msg__:'.length));
				if (msg && msg.type === 'dsh-wx-open-home') openDashboardByShortcut();
				else if (msg && msg.type === 'dsh-wx-post-created' && msg.criteria) {
					fetchCreatedEntryAndAutoCopy(msg.criteria);
				} else if (msg && msg.type === 'dsh-wx-list-action' && (msg.action === 'search' || msg.action === 'add')) {
					triggerListShortcutAction(msg.action);
				}
			} catch (e) { /* ignore */ }
		}
	});
	begin();
	installListSniffer();
	setupMultiSelectHooks();
	installPostCreateHook(document);
	waitForForm();
	bindShortcut();

	console.log('[邀约助手] 就绪（v' + VERSION + '，二合一版）：页签多开 + 拖拽重命名 + 主页仪表盘 + 自动预填 + 工作台 #dsh-fill= / Alt+Shift+V 粘贴填表。'
		+ '出问题就在控制台打 __dshWxDiag() 看现场。');

	if (document.body) scheduleMount();
	else document.addEventListener('DOMContentLoaded', scheduleMount);
})();
