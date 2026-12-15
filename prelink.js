// Links the boot's shader programs while the game is still downloading, so the
// engine's own links a moment later are hits in the browser's program cache
// (docs/BROWSER_CLIENT.md, "Shader pre-link"; docs/BOOT_SPEED_AUDIT.md, B1).
//
// A cold browser used to spend 20-24 s of the boot blocked on the GPU process:
// Godot compiles a program and draws with it in the same frame, so every first
// link held the page until it was done, one at a time. This links the same
// programs first, in a Worker on its own OffscreenCanvas context, several at
// once (half the machine's cores, at most 8: inFlightFor) with
// KHR_parallel_shader_compile, asking only COMPLETION_STATUS (which never
// waits). Chrome's program cache belongs to the GPU process, so the engine's
// context finds them there. Nothing of it runs on the page's thread: parsing
// the manifest, rebuilding the sources and every WebGL call are the Worker's.
// It links nothing new while the engine starts (hold/release, called by the
// page's shell around engine.start): its compiles beside that one long task
// made it 2.2 s longer at 4x CPU (docs/LOAD_SMOOTHNESS_AUDIT.md, L10).
//
// It links every program on every boot, warm or cold. On a warm browser
// they are cache hits and cost the page nothing (measured: warm boots as fast
// as without it), and a browser restarted after a first visit can come back
// partly warm -- six programs cached and dozens not -- which a sample of a
// few could not tell from fully warm (measured: 6.9 s of the engine's links
// came back when a six-program probe said "warm" and stopped).
//
// The manifest (prelink-<hash>.json, named by data-manifest on this script's
// tag) is recorded by the deploy from a boot of the very export it publishes
// (tools/web_publish/fingerprint.mjs): each program's two sources as runs of
// shared lines, its attribute bindings, and the extensions the engine's context
// enables -- which this context must enable too, or the cache key differs and
// nothing hits. With no manifest, no Worker, no WebGL2 or no parallel compile
// this does nothing. A program the manifest lacks the engine links itself, as it
// always did: a smaller gain, never a hitch.
(function () {
	'use strict';

	// Every program's sources, rebuilt from the manifest's shared lines; each
	// text only when first asked for.
	function decode(manifest) {
		if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.lines)
			|| !Array.isArray(manifest.texts) || !Array.isArray(manifest.programs)) {
			throw new Error('Not a pre-link manifest this page knows.');
		}
		const lines = manifest.lines;
		const built = [];
		const text = function (index) {
			if (built[index] === undefined) {
				const spans = manifest.texts[index];
				const out = [];
				for (let k = 0; k < spans.length; k += 2) {
					for (let j = 0; j < spans[k + 1]; j++) {
						out.push(lines[spans[k] + j]);
					}
				}
				built[index] = out.join('\n');
			}
			return built[index];
		};
		return manifest.programs.map(function (entry) {
			return {
				get vertex() { return text(entry[0]); },
				get fragment() { return text(entry[1]); },
				bindings: entry[2] || [],
				feedback: entry[3] || null,
				// How much there is to compile, from the run lengths alone.
				size: [entry[0], entry[1]].reduce(function (sum, index) {
					const spans = manifest.texts[index];
					for (let k = 1; k < spans.length; k += 2) {
						sum += spans[k];
					}
					return sum;
				}, 0),
			};
		});
	}

	// How many programs to have in flight at once: half the machine's logical
	// processors, at most 8 (docs/LOAD_SMOOTHNESS_AUDIT.md, L1). Every program
	// in flight is a compile in the GPU process, which takes a thread of its pool
	// -- about as wide as the machine -- and a core: 64 at once had 13 to 18 of
	// 32 threads compiling (measured), so a four-thread laptop had every core
	// taken and the whole machine stood still, the game's own thread and the
	// mouse included. Half the cores leaves the rest to the page and the system,
	// and leaves the pool a free thread for the engine's own links (`bounded`);
	// 8 stays under the 14 threads the pool reached on a 32-thread machine.
	function inFlightFor(processors) {
		const count = Math.floor(Number(processors) || 4);
		return Math.max(1, Math.min(8, Math.floor(count / 2)));
	}

	// The Worker. Self-contained: it is sent as source, with decode beside it.
	function work(decode) {
		const POLL_MS = 16;
		// How often, at most, the page hears how many are linked so far (the
		// laptop test draws it against time: docs/LAPTOP_TEST.md).
		const PROGRESS_MS = 250;
		// A link this slow is named and timed for the page (state.slowLinks), so
		// the laptop test can set it beside what the engine then waited on the
		// same program: the same on both sides says the link was not reused.
		const SLOW_LINK_MS = 200;
		const SLOW_LINKS_KEPT = 400;
		const COMPLETION_STATUS = 0x91B1;
		// FNV-1a, as the laptop test's probe names a program
		// (web/spacetimedb_bridge/src/laptop_probe.ts hashText): eight hex digits.
		const hashText = function (text) {
			let hash = 0x811c9dc5;
			for (let i = 0; i < text.length; i++) {
				hash ^= text.charCodeAt(i);
				hash = Math.imul(hash, 0x01000193);
			}
			return (hash >>> 0).toString(16).padStart(8, '0');
		};
		const report = function (state) {
			postMessage(state);
		};
		// At most this many programs in flight at once (inFlightFor), and none
		// new while the page holds the pre-link (hold, below).
		let inFlight = 0;
		let held = false;
		// Set while the queue waits on a hold with nothing in flight: the
		// release starts it again.
		let resume = null;
		onmessage = function (event) {
			if (event.data.hold !== undefined) {
				held = event.data.hold === true;
				if (!held && resume) {
					resume();
				}
				return;
			}
			const url = event.data.url;
			inFlight = event.data.inFlight;
			held = event.data.held === true;
			// Only ever set by tools/measure_web_boot.mjs, which salts every
			// shader source of a boot it measures cold; a pre-link that did not
			// salt alike could never hit.
			const salt = event.data.salt ? '\n// ' + event.data.salt + '\n' : '';
			let gl = null;
			try {
				gl = new OffscreenCanvas(1, 1).getContext('webgl2');
			} catch (err) {
				gl = null;
			}
			if (!gl) {
				report({ skipped: 'no WebGL2', done: true });
				return;
			}
			const finish = function (state) {
				const lose = gl.getExtension('WEBGL_lose_context');
				if (lose) {
					lose.loseContext();
				}
				state.done = true;
				report(state);
			};
			if (!gl.getExtension('KHR_parallel_shader_compile')) {
				finish({ skipped: 'no parallel compile' });
				return;
			}
			fetch(url).then(function (response) {
				return response.ok ? response.json() : Promise.reject(new Error('manifest ' + response.status));
			}).then(function (manifest) {
				(manifest.extensions || []).forEach(function (name) {
					gl.getExtension(name);
				});
				const programs = decode(manifest);
				// The smallest first. With a few in flight, the largest first
				// left the gate's own programs to the end of the queue: the gate's
				// first frame linked them itself, 0.3 s longer at 4x CPU, and the
				// whole set finished 5 s later (docs/LOAD_SMOOTHNESS_AUDIT.md, L1).
				// ('largest', the other way round, only for a measuring tool.)
				const order = programs.slice().sort(event.data.order === 'largest' ? function (a, b) {
					return b.size - a.size;
				} : function (a, b) {
					return a.size - b.size;
				});
				let linked = 0;
				let told = 0;
				let toldAt = 0;
				// [program, ms from its link to its completion, vertex length, fragment length], the slow ones.
				const slowLinks = [];
				let linkMs = 0;
				const link = function (entry) {
					const program = gl.createProgram();
					const vertex = gl.createShader(gl.VERTEX_SHADER);
					const fragment = gl.createShader(gl.FRAGMENT_SHADER);
					gl.shaderSource(vertex, entry.vertex + salt);
					gl.shaderSource(fragment, entry.fragment + salt);
					gl.compileShader(vertex);
					gl.compileShader(fragment);
					gl.attachShader(program, vertex);
					gl.attachShader(program, fragment);
					entry.bindings.forEach(function (binding) {
						gl.bindAttribLocation(program, binding[0], binding[1]);
					});
					if (entry.feedback) {
						gl.transformFeedbackVaryings(program, entry.feedback[0], entry.feedback[1]);
					}
					gl.linkProgram(program);
					return [program, vertex, fragment, performance.now(), entry];
				};
				const pending = [];
				let next = 0;
				const issue = function () {
					while (!held && next < order.length && pending.length < inFlight) {
						pending.push(link(order[next++]));
					}
				};
				const poll = function () {
					if (gl.isContextLost()) {
						finish({ skipped: 'context lost', programs: programs.length, linked: linked });
						return;
					}
					for (let i = pending.length - 1; i >= 0; i--) {
						const entry = pending[i];
						if (gl.getProgramParameter(entry[0], COMPLETION_STATUS)) {
							const took = performance.now() - entry[3];
							linkMs += took;
							if (took >= SLOW_LINK_MS && slowLinks.length < SLOW_LINKS_KEPT) {
								const source = entry[4];
								slowLinks.push([hashText(source.vertex) + hashText(source.fragment), Math.round(took),
									source.vertex.length, source.fragment.length]);
							}
							gl.deleteShader(entry[1]);
							gl.deleteShader(entry[2]);
							gl.deleteProgram(entry[0]);
							pending.splice(i, 1);
							linked++;
						}
					}
					if (linked > told && performance.now() - toldAt >= PROGRESS_MS) {
						told = linked;
						toldAt = performance.now();
						report({ programs: programs.length, linked: linked, linkMs: Math.round(linkMs), slowLinks: slowLinks });
					}
					issue();
					if (pending.length > 0) {
						setTimeout(poll, POLL_MS);
					} else if (next < order.length) {
						// Held with nothing in flight: nothing to ask until the
						// release.
						resume = function () {
							resume = null;
							poll();
						};
					} else {
						finish({ skipped: '', programs: programs.length, linked: linked, linkMs: Math.round(linkMs), slowLinks: slowLinks });
					}
				};
				issue();
				setTimeout(poll, POLL_MS);
			}).catch(function () {
				// A missing or unreadable manifest costs only the gain.
				finish({ skipped: 'manifest unreadable' });
			});
		};
	}

	// bounded: this pre-link never has more in flight than inFlightFor allows, so
	// the engine's own links always find a free compile thread in the GPU process
	// and the game need not wait for it to finish before drawing something new
	// (src/main/main.gd, _prelink_settled).
	// heldAt / releasedAt: when the page last held it and let it go (hold).
	// linkMs / slowLinks: the Worker's own link times, all of them summed and the
	// slow ones by program (the laptop test reads them, docs/LAPTOP_TEST.md).
	const state = { programs: 0, linked: 0, startedAt: 0, doneAt: 0, skipped: '', inFlight: 0, bounded: false, heldAt: 0, releasedAt: 0, linkMs: 0, slowLinks: [] };
	// The Worker, once there is one; until then a hold is only remembered.
	let worker = null;
	let held = false;
	let holdLimit = null;
	// hold: link nothing new until release (what is in flight finishes). The
	// page's shell holds it while the engine starts (web/loading_shell.html):
	// the engine's start is one long task on the page's thread, and the
	// pre-link's compiles beside it made it 2.2 s longer at 4x CPU and put the
	// account gate up 1.2-1.5 s later (docs/LOAD_SMOOTHNESS_AUDIT.md, L10). The
	// download before it costs the page's thread nothing, so the pre-link runs
	// in full there. A hold lets go of itself after HOLD_LIMIT_MS: a start that
	// never returns must not keep the painters, which wait for the pre-link
	// (src/core/prelink_state.gd), cold for good.
	const HOLD_LIMIT_MS = 60000;
	const release = function () {
		if (!held) {
			return;
		}
		held = false;
		clearTimeout(holdLimit);
		state.releasedAt = Math.round(performance.now());
		if (worker) {
			worker.postMessage({ hold: false });
		}
	};
	const hold = function () {
		if (held || state.doneAt || state.skipped) {
			return;
		}
		held = true;
		state.heldAt = Math.round(performance.now());
		holdLimit = setTimeout(release, HOLD_LIMIT_MS);
		if (worker) {
			worker.postMessage({ hold: true });
		}
	};
	window.LDBGPrelink = { decode: decode, inFlightFor: inFlightFor, state: state, hold: hold, release: release };

	const script = document.currentScript;
	const name = script && script.dataset ? script.dataset.manifest : '';
	// The laptop test's third run, no pre-link at all (docs/LAPTOP_TEST.md):
	// only on a page opened for the laptop test.
	const query = typeof URLSearchParams === 'function' && window.location ? new URLSearchParams(window.location.search) : null;
	if (query && query.has('laptoptest') && query.get('prelink') === 'off') {
		state.skipped = 'off (laptop test)';
		return;
	}
	if (!name) {
		state.skipped = 'no manifest';
		return;
	}
	// The sign-in window's return to the game's page (web/spacetimedb_bridge,
	// auth_session.ts): that page relays one URL and closes, and never starts the
	// engine, so linking the boot's programs there would be work for nothing in
	// the GPU process the game itself is drawing with.
	if (window.opener && /^ldbg_spacetime_/.test(window.name || '')) {
		state.skipped = 'sign-in relay';
		return;
	}
	if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
		state.skipped = 'no worker canvas';
		return;
	}
	let source = null;
	try {
		source = URL.createObjectURL(new Blob(['(' + work.toString() + ')(' + decode.toString() + ');'], { type: 'text/javascript' }));
		worker = new Worker(source);
	} catch (err) {
		state.skipped = 'no worker';
		return;
	}
	state.startedAt = Math.round(performance.now());
	worker.onmessage = function (event) {
		Object.assign(state, event.data);
		if (event.data.done) {
			state.doneAt = Math.round(performance.now());
			worker.terminate();
			URL.revokeObjectURL(source);
		}
	};
	worker.onerror = function () {
		state.skipped = 'worker failed';
		worker.terminate();
		URL.revokeObjectURL(source);
	};
	// __ldbgPrelinkInFlight and __ldbgPrelinkOrder are only ever set by
	// tools/measure_web_boot.mjs, to compare settings on one build.
	const cap = inFlightFor(typeof navigator === 'object' && navigator ? navigator.hardwareConcurrency : 0);
	state.inFlight = Number(window.__ldbgPrelinkInFlight) > 0 ? Math.floor(Number(window.__ldbgPrelinkInFlight)) : cap;
	state.bounded = state.inFlight <= cap;
	worker.postMessage({
		url: new URL(name, document.baseURI).href,
		salt: window.__ldbgShaderSalt || '',
		inFlight: state.inFlight,
		held: held,
		order: window.__ldbgPrelinkOrder === 'largest' ? 'largest' : 'smallest',
	});
}());
