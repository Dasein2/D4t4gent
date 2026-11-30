/**
 * Both rails sit on a 1px seam that doubles as a drag handle: dragging moves the boundary,
 * so a rail can be widened for long table names without collapsing it entirely.
 *
 * Widths are written as CSS variables on `main` rather than as fixed grid columns, because the
 * collapse toggles own `--asset-width` / `--context-width` themselves. A remembered width must
 * not win over a deliberate collapse, so it lives one level lower in `--asset-w` / `--context-w`.
 */
const STORAGE_KEY = "data-agent-rail-widths";
/** Keep a usable conversation column even when someone drags a rail as far as it goes. */
const CHAT_MIN = 420;

export const RAIL_LIMITS = {
  assets: { min: 200, max: 520, fallback: 288, cssVar: "--asset-w", label: "数据库资产栏" },
  context: { min: 240, max: 640, fallback: 320, cssVar: "--context-w", label: "分析上下文栏" },
};

export function clampRailWidth(rail, desired, mainWidth, otherWidth) {
  const { min, max } = RAIL_LIMITS[rail];
  const ceiling = Math.max(min, Math.min(max, mainWidth - otherWidth - CHAT_MIN));
  return Math.round(Math.max(min, Math.min(ceiling, desired)));
}

function readWidths() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeWidths(widths) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
  } catch {
    /* the live width still works without persistence */
  }
}

export function initRailResize({ main } = {}) {
  if (!main) return { destroy() {} };
  const rails = Object.keys(RAIL_LIMITS);
  const handles = {};

  function measure(rail) {
    const target = rail === "assets"
      ? main.querySelector(":scope > .sidebar")
      : main.querySelector(":scope > .context-panel");
    const width = target ? target.getBoundingClientRect().width : 0;
    return width > 0 ? width : RAIL_LIMITS[rail].fallback;
  }
  function other(rail) {
    return rail === "assets" ? "context" : "assets";
  }
  function apply(rail, width) {
    main.style.setProperty(RAIL_LIMITS[rail].cssVar, width + "px");
  }
  function reset(rail) {
    main.style.removeProperty(RAIL_LIMITS[rail].cssVar);
    const widths = readWidths();
    delete widths[rail];
    writeWidths(widths);
  }
  function remember(rail) {
    const widths = readWidths();
    widths[rail] = Math.round(measure(rail));
    writeWidths(widths);
  }
  function clamp(rail, width) {
    return clampRailWidth(rail, width, main.clientWidth, measure(other(rail)));
  }

  const stored = readWidths();
  for (const rail of rails) {
    if (Number.isFinite(stored[rail])) apply(rail, stored[rail]);
  }

  for (const rail of rails) {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "rail-splitter";
    handle.dataset.rail = rail;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", "拖动调整" + RAIL_LIMITS[rail].label + "宽度");
    handle.title = "拖动调整宽度 · 双击恢复默认";
    main.append(handle);
    handles[rail] = handle;

    let pointerId = null;
    let startX = 0;
    let startWidth = 0;
    const finish = () => {
      if (pointerId === null) return;
      pointerId = null;
      handle.classList.remove("is-dragging");
      document.body.classList.remove("rail-resizing");
      remember(rail);
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      pointerId = event.pointerId;
      startX = event.clientX;
      startWidth = measure(rail);
      handle.setPointerCapture(pointerId);
      handle.classList.add("is-dragging");
      document.body.classList.add("rail-resizing");
      event.preventDefault();
    });
    handle.addEventListener("pointermove", (event) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      // The right handle grows its rail by moving left, so the delta is mirrored there.
      const delta = rail === "assets" ? event.clientX - startX : startX - event.clientX;
      apply(rail, clamp(rail, startWidth + delta));
    });
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    handle.addEventListener("lostpointercapture", finish);
    handle.addEventListener("dblclick", () => reset(rail));
    handle.addEventListener("keydown", (event) => {
      const step = event.shiftKey ? 48 : 16;
      const towardRail = rail === "assets" ? "ArrowRight" : "ArrowLeft";
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        if (event.key === "Home") {
          reset(rail);
          event.preventDefault();
        }
        return;
      }
      const width = clamp(rail, measure(rail) + (event.key === towardRail ? step : -step));
      apply(rail, width);
      remember(rail);
      event.preventDefault();
    });
  }

  // A remembered width has to be re-clamped when the window shrinks under it.
  const onResize = () => {
    for (const rail of rails) {
      if (!main.style.getPropertyValue(RAIL_LIMITS[rail].cssVar)) continue;
      apply(rail, clamp(rail, measure(rail)));
    }
  };
  window.addEventListener("resize", onResize);

  return {
    destroy() {
      window.removeEventListener("resize", onResize);
      for (const rail of rails) {
        handles[rail].remove();
        main.style.removeProperty(RAIL_LIMITS[rail].cssVar);
      }
    },
  };
}
