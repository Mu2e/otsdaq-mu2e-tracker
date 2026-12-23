/* ROC, DTC and tracker receiver diagnostics. Loading never reads hardware. */
(function (root) {
    "use strict";
    var api = {}, macroName = "ROC FEMacro - Read DIGI Register";
    var registers = [0xB6, 0xB8, 0xB9];
    function requireValue(ok, message) { if (!ok) throw new Error(message); }
    function escapeHTML(value) {
        return String(value).replace(/[&<>"']/g, function (c) {
            return {"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[c];
        });
    }
    function hex(value) { return "0x" + value.toString(16).toUpperCase().padStart(4, "0"); }
    function scalar(value, label, signed) {
        if (Array.isArray(value)) {
            requireValue(value.length === 1, "Expected one " + label + ".");
            return scalar(value[0], label, signed);
        }
        if (typeof value === "number") {
            requireValue(Number.isSafeInteger(value) && value >= (signed ? -2147483648 : 0), "Invalid " + label + ".");
            return value;
        }
        requireValue(typeof value === "string", "Missing " + label + ".");
        var text = value.trim();
        if (text[0] === "[") {
            var values;
            try { values = JSON.parse(text); }
            catch (error) {
                // MacroMaker may annotate a scalar inside a forwarded array.
                requireValue(text[text.length - 1] === "]" && text.indexOf(",") < 0, "Expected one " + label + ".");
                return scalar(text.slice(1, -1).trim(), label, signed);
            }
            requireValue(Array.isArray(values) && values.length === 1, "Expected one " + label + ".");
            return scalar(values[0], label, signed);
        }
        var annotated = text.match(/^([+-]?\d+)\s*\(0x([0-9a-f]+)\)$/i);
        if (annotated) {
            var decimal = scalar(Number(annotated[1]), label, signed);
            requireValue(annotated[2].length <= 16, "Invalid hexadecimal " + label + ".");
            var width = annotated[2].length <= 2 ? 8 : annotated[2].length <= 4 ? 16 : annotated[2].length <= 8 ? 32 : 64;
            var hexValue = BigInt("0x" + annotated[2]);
            requireValue((decimal < 0 ? BigInt.asUintN(width, BigInt(decimal)) : BigInt(decimal)) === hexValue,
                         "Inconsistent " + label + ".");
            return decimal;
        }
        requireValue(/^(?:[+-]?\d+|0x[0-9a-f]+)$/i.test(text), "Invalid " + label + ".");
        return scalar(Number(text), label, signed);
    }
    function output(outputs, name) {
        var keys = Object.keys(outputs).filter(function (key) {
            return key.trim().replace(/\s+/g, " ").toLowerCase() === name;
        });
        requireValue(keys.length === 1, "Missing or ambiguous " + name + ".");
        var raw = outputs[keys[0]];
        try { return scalar(raw, name, name === "return code"); }
        catch (error) { throw new Error((error.message || String(error)) + " Received: " + String(raw)); }
    }
    function readFailure(code) {
        var meanings = {"-1":"invalid DIGIRW input", "-2":"unexpected DIGIRW reply length", "-3":"DIGIRW read exception"};
        return "Register read failed (return code " + code + (meanings[code] ? ": " + meanings[code] : "") + ").";
    }
    function rawReply(result) {
        if (!result) return "No response.";
        // Preserve only diagnostic outputs, never request/session credentials.
        return JSON.stringify({error:result.error || null, targets:(result.targets || []).map(function (target) {
            var outputs = {};
            Object.keys(target.outputs || {}).forEach(function (key) {
                if (["target roc", "return code", "value", "link summary"].indexOf(key.trim().replace(/\s+/g, " ").toLowerCase()) >= 0)
                    outputs[key] = target.outputs[key];
            });
            return {uid:target.uid, outputs:outputs};
        })}, null, 2);
    }
    function rawFailureHTML(reading) {
        return reading.error && reading.rawReply ? "<details class='tracker-receiver-raw-reply'><summary>Raw response for " +
            hex(reading.address) + "</summary><pre style='white-space:pre-wrap;text-align:left'>" +
            escapeHTML(reading.rawReply) + "</pre></details>" : "";
    }
    api.target = function (uid, hardware, dtcs) {
        var identity = typeof uid === "string" && uid.match(/^(Trk\d+_DTC[01])_ROC([0-5])$/i);
        requireValue(identity, "Select one tracker ROC.");
        var matching = dtcs.filter(function (dtc) {
            return dtc.name === identity[1] && dtc.enabled && dtc.rocs.some(function (roc) {
                return roc.name === uid && roc.enabled === "1";
            });
        });
        requireValue(matching.length === 1, "The selected ROC or its DTC is disabled or unavailable.");
        var info = hardware.getROCMacros(uid);
        requireValue(info && info.dtcUID === identity[1] && info.linkIndex === Number(identity[2]),
                     "Selected ROC link does not match its parent DTC.");
        var macro = info.macros && info.macros[macroName];
        requireValue(macro && Array.isArray(macro.inputs), "Read DIGI Register is unavailable.");
        var linkInputs = macro.inputs.filter(function (name) { return /target\s+roc|roc.*(?:target|mask)/i.test(name); });
        requireValue(macro.inputs.length === 3 && linkInputs.length === 1 &&
                     macro.inputs.indexOf("Address") >= 0 && macro.inputs.indexOf("HvCal") >= 0,
                     "Read DIGI Register inputs are incompatible.");
        return {uid:uid, dtcUID:info.dtcUID, link:info.linkIndex, linkInput:linkInputs[0]};
    };
    api.parseRead = function (result, target) {
        requireValue(result && !result.error, result && result.error || "Missing read response.");
        requireValue(Array.isArray(result.targets) && result.targets.length === 1,
                     "Expected one DTC response.");
        var response = result.targets[0];
        requireValue(response.uid === target.dtcUID, "Response came from a different DTC.");
        var outputs = response.outputs || {};
        requireValue(output(outputs, "target roc") === target.link, "Response came from a different ROC.");
        var code = output(outputs, "return code");
        requireValue(code === 0, readFailure(code));
        var value = output(outputs, "value");
        requireValue(value <= 0xFFFF, "Read value exceeds 16 bits.");
        return value;
    };
    api.read = async function (target, runMacro) {
        // Fixed internal addresses and one explicit link: never use an all-ROC default.
        requireValue(target && Number.isInteger(target.link) && target.link >= 0 && target.link <= 5 &&
                     typeof target.dtcUID === "string" && typeof target.linkInput === "string",
                     "Invalid receiver diagnostic target.");
        var readings = [];
        for (var i = 0; i < registers.length; ++i) {
            var address = registers[i], inputs = {Address:String(address), HvCal:"3"};
            inputs[target.linkInput] = String(target.link);
            var reading = {address:address, value:null, error:null, rawReply:null, time:new Date().toISOString()};
            try {
                var result = await new Promise(function (resolve, reject) {
                    try { runMacro(target.dtcUID, macroName, inputs, resolve); }
                    catch (error) { reject(error); }
                });
                reading.rawReply = rawReply(result);
                reading.value = api.parseRead(result, target);
            } catch (error) { reading.error = error.message || String(error); }
            readings.push(reading);
        }
        return {target:target, readings:readings};
    };
    api.plan = function (dtcUIDs, hardware, dtcs) {
        requireValue(Array.isArray(dtcUIDs), "Missing DTC scope.");
        var seen = {};
        return dtcUIDs.map(function (uid) {
            requireValue(typeof uid === "string" && /^Trk\d+_DTC[01]$/i.test(uid) && !seen[uid], "Invalid or duplicate DTC target.");
            seen[uid] = true;
            var group = {uid:uid, rocs:[], error:null, skippedReason:null, done:false};
            var matches = dtcs.filter(function (dtc) { return dtc.name === uid; });
            if (matches.length !== 1) { group.error = "DTC configuration is missing or ambiguous."; return group; }
            if (!matches[0].enabled) { group.skippedReason = "DTC disabled."; return group; }
            var links = {}, rocUIDs = {};
            matches[0].rocs.forEach(function (roc) {
                var row = {uid:roc.name, target:null, report:null, error:null, skipped:false};
                if (roc.enabled !== "1") { row.skipped = true; group.rocs.push(row); return; }
                try {
                    requireValue(!rocUIDs[roc.name], "Duplicate configured ROC.");
                    rocUIDs[roc.name] = true;
                    var target = api.target(roc.name, hardware, dtcs);
                    requireValue(!links[target.link], "Duplicate configured ROC link.");
                    links[target.link] = true;
                    row.target = target;
                } catch (error) { row.error = error.message || String(error); }
                group.rocs.push(row);
            });
            if (!group.rocs.some(function (row) { return !row.skipped; }))
                group.skippedReason = "No enabled ROCs.";
            return group;
        });
    };
    api.readPlan = async function (plan, runMacro, onUpdate) {
        var next = 0;
        async function worker() {
            while (next < plan.length) {
                var group = plan[next++];
                // One worker per DTC; never overlap commands within one DTC.
                for (var i = 0; i < group.rocs.length; ++i) {
                    var row = group.rocs[i];
                    if (row.target && !row.skipped && !row.error) {
                        try { row.report = await api.read(row.target, runMacro); }
                        catch (error) { row.error = error.message || String(error); }
                        if (onUpdate) onUpdate(group, false);
                    }
                }
                group.done = true;
                if (onUpdate) onUpdate(group, true);
            }
        }
        await Promise.all(Array.from({length:plan.length}, worker));
        return plan;
    };
    api.check = function (report) {
        var readings = report && Array.isArray(report.readings) ? report.readings : [];
        var byAddress = {}, failures = [], readFailures = [];
        registers.forEach(function (address) {
            var matches = readings.filter(function (r) { return r && r.address === address; });
            var r = matches.length === 1 ? matches[0] : null;
            if (!r || r.error || !Number.isInteger(r.value) || r.value < 0 || r.value > 0xFFFF) {
                var message = r && r.error || (matches.length > 1 ? "Duplicate register response." : "Missing or invalid register response.");
                byAddress[address] = {address:address, value:null, error:message, time:r && r.time || ""};
                var failure = {address:address, reason:hex(address) + ": " + message};
                failures.push(failure); readFailures.push(failure);
                return;
            }
            byAddress[address] = r;
            if (address === 0xB6 && r.value !== 0x000F)
                failures.push({address:address, reason:hex(address) + " is " + hex(r.value) + "; expected 0x000F."});
            if (address !== 0xB6 && r.value !== 0) {
                var side = address === 0xB8 ? "CAL" : "HV";
                failures.push({address:address, reason:hex(address) + " has " + side + "0=" + (r.value & 255) +
                    ", " + side + "1=" + ((r.value >> 8) & 255) + "; expected both 0."});
            }
        });
        if (readings.length !== 3) {
            var shape = {address:null, reason:"Expected exactly three register responses."};
            failures.push(shape); readFailures.push(shape);
        }
        return {passed:failures.length === 0, readOK:readFailures.length === 0,
                failures:failures, readFailures:readFailures, byAddress:byAddress};
    };
    api.reportPassed = function (report) { return api.check(report).passed; };
    api.groupPassed = function (group) {
        return !group.error && group.rocs.every(function (row) {
            return row.skipped || (!row.error && row.report && api.reportPassed(row.report));
        });
    };
    // Keep older open pages compatible while the static module is updated.
    api.groupReadSucceeded = api.groupPassed;
    api.renderPlan = function (plan, label, complete) {
        var total = 0, finished = 0, failed = 0, readFailed = 0, skipped = 0, groupErrors = 0;
        plan.forEach(function (group) {
            if (group.error) groupErrors++;
            group.rocs.forEach(function (row) {
                if (row.skipped) { skipped++; return; }
                total++;
                if (row.report || row.error) finished++;
                if (row.error || row.report && !api.reportPassed(row.report) || complete && !row.report) failed++;
                if (row.error || row.report && !api.check(row.report).readOK || complete && !row.report) readFailed++;
            });
        });
        var overallFailed = failed > 0 || groupErrors > 0;
        var overallState = overallFailed ? "FAIL" : complete && total > 0 ? "PASS" : complete ? "SKIPPED" : "Reading";
        var html = "<h3>Receiver Status · " + escapeHTML(label) + "</h3><p role='status' class='tracker-receiver-summary " +
            (overallFailed ? "tracker-receiver-fail" : complete && total > 0 ? "tracker-receiver-pass" : "") + "'><strong>" +
            overallState + "</strong> · " + finished + " / " + total + " enabled ROCs complete; " + failed + " failed; " + readFailed + " with read failures; " +
            skipped + " disabled ROCs skipped" + (groupErrors ? "; " + groupErrors + " DTC configuration errors" : "") +
            (complete ? "." : ". Reading...") + "</p>";
        plan.forEach(function (group) {
            var groupFailed = !!group.error || group.rocs.some(function (row) {
                return !row.skipped && (row.error || row.report && !api.reportPassed(row.report) || complete && !row.report);
            });
            var groupState = group.skippedReason ? "SKIPPED" : groupFailed ? "FAIL" : group.done ? "PASS" : "Reading";
            html += "<section class='tracker-receiver-dtc'><h4 class='" + (groupFailed ? "tracker-receiver-fail" : "") + "'>" +
                escapeHTML(group.uid) + " · " + groupState + "</h4>";
            if (group.error || group.skippedReason) {
                html += "<p class='" + (group.error ? "badValue" : "placeholder-text") + "'>" +
                    escapeHTML(group.error || "Skipped: " + group.skippedReason) + "</p></section>";
                return;
            }
            html += "<div class='tracker-counters-scroll'><table class='tracker-counters-table'><thead><tr>" +
                "<th scope='col'>ROC</th><th scope='col'>Status</th><th scope='col'>0xB6</th>" +
                "<th scope='col'>0xB8</th><th scope='col'>0xB9</th>";
            ["CAL0", "CAL1", "HV0", "HV1"].forEach(function (lane) {
                html += "<th scope='col'>" + lane + "<br>Aligned / errors</th>";
            });
            html += "</tr></thead><tbody>";
            group.rocs.forEach(function (row) {
                var assessment = row.report ? api.check(row.report) : null;
                var readings = assessment ? assessment.byAddress : {}, errors = assessment ? assessment.failures.map(function (f) { return f.reason; }) : [];
                if (row.error) errors.push(row.error);
                if (complete && !row.skipped && !row.report && !row.error) errors.push("No receiver status response.");
                var state = row.skipped ? "Skipped (disabled)" : errors.length ? "FAIL" : row.report ? "PASS" : "Pending";
                html += "<tr" + (row.skipped ? " class='counter-disabled'" : errors.length ? " class='tracker-receiver-fail'" : "") + "><th scope='row'>" +
                    escapeHTML(row.target ? "ROC " + row.target.link : row.uid) + "</th><td>" + state + "</td>";
                registers.forEach(function (address) {
                    var r = readings[address], value = row.skipped ? "—" : row.report || row.error ? "Unavailable" : "Pending";
                    if (r && !r.error && r.value !== null) value = hex(r.value) + " (" + r.value + ")";
                    var registerFailed = assessment && assessment.failures.some(function (f) { return f.address === address; });
                    html += "<td" + (registerFailed ? " class='tracker-receiver-check-fail'" : "") + " title='" +
                        escapeHTML(r ? r.time + (r.error ? ": " + r.error : " UTC") : "") + "'>" + escapeHTML(value) + "</td>";
                });
                [0, 1, 2, 3].forEach(function (i) {
                    var a = readings[0xB6], e = readings[i < 2 ? 0xB8 : 0xB9];
                    var aligned = a && !a.error && a.value !== null ? ((a.value & (1 << i)) ? "Yes" : "No") : "Unavailable";
                    var count = e && !e.error && e.value !== null ? (e.value >> (8 * (i % 2))) & 255 : "Unavailable";
                    var laneFailed = aligned === "No" || aligned === "Unavailable" || count === "Unavailable" || count > 0;
                    html += "<td" + (!row.skipped && row.report && laneFailed ? " class='tracker-receiver-check-fail'" : "") + ">" +
                        (row.skipped ? "—" : !row.report && !row.error && !complete ? "Pending" : aligned + " / " + count) + "</td>";
                });
                html += "</tr>";
                if (errors.length) html += "<tr><td colspan='9' class='badValue'>" + escapeHTML(row.uid + ": " + errors.join("; ")) +
                    (row.report ? row.report.readings.map(rawFailureHTML).join("") : "") + "</td></tr>";
            });
            html += "</tbody></table></div></section>";
        });
        return html + "<p>Raw values are hex (decimal); hover over a raw value for its UTC read time. " +
            "0xB6 bits 0–3 are CAL0, CAL1, HV0, HV1 alignment. 0xB8 low/high bytes are CAL0/CAL1 errors; " +
            "0xB9 low/high bytes are HV0/HV1 errors. Error counters wrap at 256 and count receiver-clock cycles " +
            "with invalid receive data, 8b/10b disparity errors or code violations after valid data has been seen. " +
            "PASS requires 0xB6 = 0x000F, 0xB8 = 0 and 0xB9 = 0, with all reads successful. " +
            "Any nonzero error count fails, including retained history. Alignment is instantaneous. " +
            "Reads are sequential within each DTC; counters are not reset.</p>";
    };
    api.render = function (report) {
        var assessment = api.check(report), byAddress = assessment.byAddress;
        var html = "<h3>Receiver Status · " + escapeHTML(report.target.uid) + "</h3>" +
            "<p role='status' class='tracker-receiver-summary " + (assessment.passed ? "tracker-receiver-pass" : "tracker-receiver-fail") +
            "'><strong>" + (assessment.passed ? "PASS" : "FAIL") + "</strong> · " +
            (assessment.readOK ? "3 of 3 register reads succeeded." : "Some register reads failed; unavailable fields are shown below.") + "</p>" +
            (assessment.failures.length ? "<ul class='badValue'>" + assessment.failures.map(function (f) {
                return "<li>" + escapeHTML(f.reason) + "</li>";
            }).join("") + "</ul>" : "") +
            "<div class='tracker-counters-scroll'><table class='tracker-counters-table'><thead><tr>" +
            "<th scope='col'>Internal register</th><th scope='col'>Raw value</th><th scope='col'>Read time (UTC)</th></tr></thead><tbody>";
        registers.forEach(function (address) {
            var r = byAddress[address];
            var registerFailed = assessment.failures.some(function (f) { return f.address === address; });
            html += "<tr" + (registerFailed ? " class='tracker-receiver-fail'" : "") + "><th scope='row'>" + hex(address) + "</th><td>" +
                (r && !r.error && r.value !== null ? hex(r.value) + " (" + r.value + ")" :
                 "<span class='badValue'>" + escapeHTML(r && r.error || "Unavailable") + "</span>") +
                "</td><td>" + escapeHTML(r && r.time || "") + "</td></tr>";
        });
        html += "</tbody></table></div>" + report.readings.map(rawFailureHTML).join("") +
            "<div class='tracker-counters-scroll'><table class='tracker-counters-table'>" +
            "<thead><tr><th scope='col'>Lane</th><th scope='col'>Aligned now</th>" +
            "<th scope='col'>Error counter (0–255)</th></tr></thead><tbody>";
        ["CAL0", "CAL1", "HV0", "HV1"].forEach(function (lane, i) {
            var alignment = byAddress[0xB6], errors = byAddress[i < 2 ? 0xB8 : 0xB9];
            var aligned = alignment && !alignment.error && alignment.value !== null ? !!(alignment.value & (1 << i)) : null;
            var count = errors && !errors.error && errors.value !== null ? (errors.value >> (8 * (i % 2))) & 0xFF : null;
            var laneFailed = aligned !== true || count === null || count > 0;
            html += "<tr" + (laneFailed ? " class='tracker-receiver-fail'" : "") + "><th scope='row'>" + lane + "</th><td>" +
                (aligned === null ? "Unavailable" : aligned ? "Yes" : "<span class='badValue'>No</span>") +
                "</td><td>" + (count === null ? "Unavailable" : count) + "</td></tr>";
        });
        return html + "</tbody></table></div><p>0xB6 bits 0–3: CAL0, CAL1, HV0, HV1 alignment. " +
            "0xB8: CAL0 low byte, CAL1 high byte. 0xB9: HV0 low byte, HV1 high byte.</p>" +
            "<p>Each error counter counts receiver-clock cycles with invalid receive data, an 8b/10b disparity error, " +
            "or a code violation after valid data has first been seen. It wraps at 256; this is not a lost-packet count. " +
            "Alignment is an instantaneous readback and can coexist with intermittent errors. " +
            "PASS requires 0xB6 = 0x000F, 0xB8 = 0 and 0xB9 = 0, with all reads successful. " +
            "Any nonzero error count fails, including retained history. Registers are read sequentially; counters are not reset.</p>";
    };
    root.TrackerReceiverStatus = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
