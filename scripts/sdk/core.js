/**
 * KidsLab platform SDK — always injected into built courseware.
 * Preferences, i18n, progress, and shared BGM stay local; analytics extends this object only when configured.
 */
(() => {
  'use strict';

  const w = window;
  const cool = w.cool || {};
  if (cool.sdkVersion) return;

  /* 触控延时优化：取消双击缩放的手势仲裁等待，点按即时响应。
     只收紧浏览器手势，不影响课件内 touch-action:none 的拖拽画布。 */
  try { document.documentElement.style.touchAction = 'manipulation'; } catch { /* noop */ }

  const configuredCourseId = '__COURSE_ID__';
  const pathParts = location.pathname.split('/').filter(Boolean);
  const pathTail = pathParts.at(-1) || '';
  const inferredCourseId = pathTail.includes('.') ? pathParts.at(-2) : pathTail;
  const courseId = configuredCourseId.startsWith('__') ? inferredCourseId : configuredCourseId;

  const injectedBgm = '__BGM_CONFIG__';
  const bgmConfig = injectedBgm && typeof injectedBgm === 'object' && injectedBgm.url ? injectedBgm : null;

  const storage = {
    get(key, fallback = null) {
      try {
        const value = localStorage.getItem(key);
        return value === null ? fallback : value;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, value);
        return true;
      } catch {
        return false;
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
        return true;
      } catch {
        return false;
      }
    },
  };

  const listeners = new Set();
  const validLangs = new Set(['zh', 'en']);
  const validThemes = new Set(['light', 'dark']);
  const systemLang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  let systemTheme = 'light';
  try {
    systemTheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    // Browsers without matchMedia use the light theme.
  }

  let lang = storage.get('kidslab.lang', systemLang);
  let theme = storage.get('kidslab.theme', systemTheme);
  if (!validLangs.has(lang)) lang = systemLang;
  if (!validThemes.has(theme)) theme = systemTheme;

  function applyDocument() {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.theme = theme;
  }

  function notify(kind, value) {
    const change = { kind, value };
    for (const listener of [...listeners]) listener(change);
    w.dispatchEvent(new CustomEvent(`${kind}change`, { detail: { [kind]: value } }));
  }

  const preferences = {
    get lang() {
      return lang;
    },
    get theme() {
      return theme;
    },
    setLang(value) {
      if (!validLangs.has(value)) throw new RangeError(`Unsupported language: ${value}`);
      if (value === lang) return;
      lang = value;
      storage.set('kidslab.lang', value);
      applyDocument();
      notify('lang', value);
    },
    setTheme(value) {
      if (!validThemes.has(value)) throw new RangeError(`Unsupported theme: ${value}`);
      if (value === theme) return;
      theme = value;
      storage.set('kidslab.theme', value);
      applyDocument();
      notify('theme', value);
    },
    toggleLang() {
      this.setLang(lang === 'zh' ? 'en' : 'zh');
    },
    toggleTheme() {
      this.setTheme(theme === 'light' ? 'dark' : 'light');
    },
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('Preference listener must be a function');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function bindI18n(messages, options = {}) {
    if (!messages || typeof messages !== 'object') throw new TypeError('Messages must be an object');
    const root = options.root || document;
    if (!root.querySelectorAll && !root.matches) throw new TypeError('i18n root must be a Document or Element');

    function t(key, ...args) {
      const value = messages[lang]?.[key] ?? messages.zh?.[key] ?? messages.en?.[key];
      if (typeof value === 'function') return value(...args);
      return value ?? key;
    }

    function render(kind = 'lang') {
      const nodes = [];
      if (root.matches?.('[data-t]')) nodes.push(root);
      if (root.querySelectorAll) nodes.push(...root.querySelectorAll('[data-t]'));
      for (const node of nodes) {
        const value = t(node.dataset.t);
        if (typeof value === 'string') node.textContent = value;
      }
      options.onChange?.({ kind, lang, theme, t });
    }

    const unsubscribe = preferences.subscribe(({ kind }) => {
      if (kind === 'lang') render('lang');
      else options.onChange?.({ kind, lang, theme, t });
    });
    render('init');

    return {
      t,
      render,
      destroy: unsubscribe,
    };
  }

  const progressKey = courseId ? `kidslab.progress.${courseId}` : '';
  function readProgress() {
    if (!progressKey) return null;
    try {
      const value = JSON.parse(storage.get(progressKey, 'null'));
      if (!value || !['played', 'completed'].includes(value.status)) return null;
      return value;
    } catch {
      return null;
    }
  }

  function writeProgress(status, stage) {
    if (!progressKey) return null;
    const current = readProgress() || {};
    const next = {
      status: current.status === 'completed' ? 'completed' : status,
      stage: stage || current.stage || '',
      updatedAt: Date.now(),
    };
    /* 同一 stage 再访也刷新 updatedAt，供主站「最近探索的」排序 */
    storage.set(progressKey, JSON.stringify(next));
    return next;
  }

  const progress = {
    get: readProgress,
    clear() {
      if (!progressKey) return false;
      return storage.remove(progressKey);
    },
  };

  /* ---------- Shared BGM Controller ---------- */
  const SOUND_MUTE_KEY = 'kidslab.sound.muted';
  function readMuted() {
    const v = storage.get(SOUND_MUTE_KEY, '0');
    return v === '1' || v === 'true';
  }

  function createSharedBgm(cfg) {
    let muted = readMuted();
    let unlocked = false;
    let audioEl = null;
    let rampRaf = 0;
    let btnEl = null;
    const targetVol = typeof cfg?.volume === 'number' ? Math.max(0.02, Math.min(0.4, cfg.volume)) : 0.17;

    function cancelRamp() {
      if (rampRaf) {
        try { cancelAnimationFrame(rampRaf); } catch { /* noop */ }
        rampRaf = 0;
      }
    }

    function fadeVolume(to, ms = 850) {
      if (!audioEl) return;
      cancelRamp();
      const from = Number.isFinite(audioEl.volume) ? audioEl.volume : 0;
      const start = performance.now();
      const step = (now) => {
        if (!audioEl) return;
        const p = ms <= 0 ? 1 : Math.min(1, (now - start) / ms);
        audioEl.volume = Math.max(0, Math.min(1, from + (to - from) * p));
        if (p < 1) rampRaf = requestAnimationFrame(step);
        else rampRaf = 0;
      };
      rampRaf = requestAnimationFrame(step);
    }

    function ensureAudio() {
      if (audioEl || !cfg?.url) return audioEl;
      try {
        const el = new Audio();
        el.loop = true;
        el.preload = 'none';
        el.volume = 0;
        el.src = cfg.url;
        audioEl = el;
      } catch {
        audioEl = null;
      }
      return audioEl;
    }

    function stopAudio() {
      cancelRamp();
      if (!audioEl) return;
      try {
        audioEl.pause();
        audioEl.volume = 0;
      } catch { /* noop */ }
    }

    function startAudio() {
      if (!cfg?.url || muted || document.hidden) return;
      const el = ensureAudio();
      if (!el) return;
      try {
        el.volume = 0;
        const p = el.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (!muted && !document.hidden) fadeVolume(targetVol, 900);
            else stopAudio();
          }).catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              unlocked = false;
              armUnlock();
            }
          });
        } else {
          fadeVolume(targetVol, 900);
        }
      } catch { /* audio is optional */ }
    }

    function onFirstGesture() {
      unlocked = true;
      disarmUnlock();
      if (!muted && !document.hidden) startAudio();
    }

    function armUnlock() {
      if (!cfg?.url) return;
      w.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
      w.addEventListener('keydown', onFirstGesture, { capture: true, passive: true });
      w.addEventListener('touchstart', onFirstGesture, { capture: true, passive: true });
    }

    function disarmUnlock() {
      w.removeEventListener('pointerdown', onFirstGesture, { capture: true });
      w.removeEventListener('keydown', onFirstGesture, { capture: true });
      w.removeEventListener('touchstart', onFirstGesture, { capture: true });
    }

    function styleButton() {
      if (!btnEl) return;
      const dark = theme === 'dark';
      const zh = lang === 'zh';
      const label = muted
        ? (zh ? '开启背景音乐' : 'Play background music')
        : (zh ? '关闭背景音乐' : 'Mute background music');
      btnEl.textContent = muted ? '♪' : '♫';
      btnEl.title = label;
      btnEl.setAttribute('aria-label', label);
      btnEl.setAttribute('aria-pressed', String(!muted));
      const hasStarmapBack = Boolean(document.querySelector('.kidslab-starmap-back'));
      btnEl.style.bottom = hasStarmapBack ? '64px' : '14px';
      btnEl.style.color = muted
        ? (dark ? 'rgba(226,232,240,.52)' : 'rgba(51,65,85,.52)')
        : (dark ? '#e2e8f0' : '#1e293b');
      btnEl.style.background = dark ? 'rgba(15,23,42,.74)' : 'rgba(255,255,255,.78)';
      btnEl.style.borderColor = dark ? 'rgba(148,163,184,.32)' : 'rgba(15,23,42,.16)';
    }

    function mountButton() {
      if (!cfg?.url || btnEl) return;
      if (document.getElementById('musicBtn') || document.getElementById('kidslabBgmBtn')) return;
      const btn = document.createElement('button');
      btn.id = 'kidslabBgmBtn';
      btn.type = 'button';
      btn.className = 'kidslab-bgm-toggle';
      btn.style.cssText = [
        'position:fixed',
        'right:14px',
        'bottom:14px',
        'z-index:2147482900',
        'width:36px',
        'height:36px',
        'padding:0',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'font-size:16px',
        'line-height:1',
        'border-radius:50%',
        'border:1px solid rgba(15,23,42,.16)',
        'box-shadow:0 3px 12px rgba(0,0,0,.18)',
        'backdrop-filter:blur(8px)',
        '-webkit-backdrop-filter:blur(8px)',
        'cursor:pointer',
        'transition:transform .16s ease,opacity .16s ease',
      ].join(';');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        unlocked = true;
        disarmUnlock();
        api.toggle();
      });
      document.body.appendChild(btn);
      btnEl = btn;
      styleButton();
      // Re-check starmap back button after DOM settles
      setTimeout(styleButton, 0);
    }

    function setMuted(next) {
      const m = Boolean(next);
      muted = m;
      storage.set(SOUND_MUTE_KEY, m ? '1' : '0');
      styleButton();
      if (m) stopAudio();
      else if (unlocked && !document.hidden) startAudio();
    }

    if (cfg?.url) {
      armUnlock();
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopAudio();
        else if (unlocked && !muted) startAudio();
      });
      w.addEventListener('storage', (e) => {
        if (e.key !== SOUND_MUTE_KEY) return;
        const next = readMuted();
        if (next === muted) return;
        muted = next;
        styleButton();
        if (muted) stopAudio();
        else if (unlocked && !document.hidden) startAudio();
      });
      preferences.subscribe(styleButton);
      if (document.body) mountButton();
      else document.addEventListener('DOMContentLoaded', mountButton);
    }

    const api = {
      managed: Boolean(cfg?.url),
      theme: cfg?.theme || null,
      url: cfg?.url || null,
      isMuted: () => muted,
      setMuted,
      toggle: () => setMuted(!muted),
      play: () => {
        unlocked = true;
        disarmUnlock();
        if (muted) setMuted(false);
        else startAudio();
      },
      pause: stopAudio,
    };
    return api;
  }

  cool.sdkVersion = 2;
  cool.courseId = courseId;
  cool.storage = storage;
  cool.preferences = preferences;
  cool.bindI18n = bindI18n;
  cool.progress = progress;
  cool.bgm = createSharedBgm(bgmConfig);
  if (typeof cool.track !== 'function') cool.track = () => {};
  cool.stage = (name) => {
    if (typeof name !== 'string' || !name) return;
    writeProgress('played', name.slice(0, 48));
  };
  cool.complete = () => writeProgress('completed');
  w.cool = cool;
  applyDocument();
})();

/* 繁體中文（台灣）顯示轉換：課程內頁文字簡轉繁，原文不變 */
(function(){
var MAP={"万": "萬", "与": "與", "丑": "醜", "专": "專", "业": "業", "丛": "叢", "东": "東", "丝": "絲", "丢": "丟", "两": "兩", "严": "嚴", "个": "個", "丰": "豐", "临": "臨", "为": "為", "举": "舉", "么": "麼", "义": "義", "乐": "樂", "习": "習", "书": "書", "买": "買", "乱": "亂", "争": "爭", "于": "於", "亏": "虧", "云": "雲", "亚": "亞", "产": "產", "亲": "親", "亿": "億", "仅": "僅", "从": "從", "仓": "倉", "仪": "儀", "们": "們", "价": "價", "众": "眾", "优": "優", "伙": "夥", "会": "會", "传": "傳", "伦": "倫", "伪": "偽", "体": "體", "余": "餘", "佣": "傭", "侦": "偵", "侧": "側", "倾": "傾", "偿": "償", "储": "儲", "儿": "兒", "兰": "蘭", "关": "關", "兹": "茲", "养": "養", "兽": "獸", "内": "內", "冈": "岡", "册": "冊", "写": "寫", "军": "軍", "农": "農", "冯": "馮", "冲": "衝", "决": "決", "况": "況", "冻": "凍", "净": "淨", "准": "準", "凉": "涼", "减": "減", "凑": "湊", "几": "幾", "凭": "憑", "凯": "凱", "击": "擊", "划": "劃", "则": "則", "刚": "剛", "创": "創", "删": "刪", "别": "別", "刹": "剎", "剂": "劑", "剧": "劇", "劝": "勸", "办": "辦", "务": "務", "动": "動", "励": "勵", "劲": "勁", "势": "勢", "勋": "勳", "匀": "勻", "匮": "匱", "区": "區", "医": "醫", "华": "華", "协": "協", "单": "單", "占": "佔", "卤": "滷", "卧": "臥", "卫": "衛", "却": "卻", "厂": "廠", "厅": "廳", "历": "歷", "压": "壓", "厘": "釐", "厦": "廈", "厨": "廚", "参": "參", "双": "雙", "发": "發", "变": "變", "叠": "疊", "台": "臺", "叶": "葉", "号": "號", "后": "後", "吓": "嚇", "吗": "嗎", "吨": "噸", "听": "聽", "启": "啟", "员": "員", "呜": "嗚", "咸": "鹹", "响": "響", "哒": "噠", "哗": "譁", "唤": "喚", "啮": "齧", "啸": "嘯", "喂": "餵", "喷": "噴", "团": "團", "园": "園", "围": "圍", "国": "國", "图": "圖", "圆": "圓", "场": "場", "坏": "壞", "块": "塊", "坚": "堅", "坞": "塢", "坠": "墜", "垒": "壘", "垫": "墊", "埚": "堝", "墙": "牆", "壮": "壯", "声": "聲", "壳": "殼", "壶": "壺", "处": "處", "备": "備", "复": "復", "够": "夠", "头": "頭", "夸": "誇", "夹": "夾", "奖": "獎", "奥": "奧", "妈": "媽", "娅": "婭", "学": "學", "宝": "寶", "实": "實", "宠": "寵", "审": "審", "宫": "宮", "宽": "寬", "宾": "賓", "对": "對", "寻": "尋", "导": "導", "将": "將", "尔": "爾", "尘": "塵", "尝": "嘗", "尸": "屍", "尽": "盡", "层": "層", "屉": "屜", "属": "屬", "屿": "嶼", "岁": "歲", "岛": "島", "岩": "巖", "岭": "嶺", "崭": "嶄", "币": "幣", "帅": "帥", "师": "師", "带": "帶", "帧": "幀", "帮": "幫", "幂": "冪", "干": "幹", "并": "並", "广": "廣", "庆": "慶", "库": "庫", "应": "應", "庙": "廟", "废": "廢", "开": "開", "异": "異", "弃": "棄", "张": "張", "弯": "彎", "弹": "彈", "强": "強", "归": "歸", "当": "當", "录": "錄", "彻": "徹", "征": "徵", "径": "徑", "忆": "憶", "怀": "懷", "态": "態", "总": "總", "恒": "恆", "悬": "懸", "惊": "驚", "惩": "懲", "惯": "慣", "戏": "戲", "战": "戰", "户": "戶", "扑": "撲", "托": "託", "执": "執", "扩": "擴", "扫": "掃", "扬": "揚", "抚": "撫", "抛": "拋", "抢": "搶", "护": "護", "报": "報", "担": "擔", "拟": "擬", "拢": "攏", "拣": "揀", "拥": "擁", "拦": "攔", "拧": "擰", "拨": "撥", "择": "擇", "挂": "掛", "挡": "擋", "挣": "掙", "挤": "擠", "挥": "揮", "损": "損", "换": "換", "捣": "搗", "据": "據", "掷": "擲", "搅": "攪", "携": "攜", "摄": "攝", "摆": "擺", "摇": "搖", "摊": "攤", "撑": "撐", "攒": "攢", "敌": "敵", "敛": "斂", "数": "數", "斗": "鬥", "断": "斷", "无": "無", "旧": "舊", "时": "時", "昼": "晝", "显": "顯", "晓": "曉", "晕": "暈", "暂": "暫", "术": "術", "机": "機", "杀": "殺", "杂": "雜", "权": "權", "杠": "槓", "条": "條", "来": "來", "极": "極", "构": "構", "枢": "樞", "柜": "櫃", "柠": "檸", "栅": "柵", "标": "標", "栋": "棟", "栏": "欄", "树": "樹", "栖": "棲", "样": "樣", "档": "檔", "桥": "橋", "桩": "樁", "梦": "夢", "检": "檢", "棱": "稜", "椭": "橢", "楼": "樓", "槛": "檻", "横": "橫", "橱": "櫥", "欢": "歡", "欧": "歐", "残": "殘", "毕": "畢", "气": "氣", "氢": "氫", "汇": "匯", "汉": "漢", "污": "汙", "没": "沒", "泄": "洩", "泽": "澤", "洁": "潔", "洒": "灑", "浅": "淺", "浆": "漿", "浇": "澆", "浊": "濁", "测": "測", "浏": "瀏", "浑": "渾", "浓": "濃", "涂": "塗", "涌": "湧", "涟": "漣", "润": "潤", "涨": "漲", "淀": "澱", "渐": "漸", "渗": "滲", "温": "溫", "游": "遊", "湾": "灣", "湿": "溼", "溃": "潰", "滚": "滾", "滞": "滯", "满": "滿", "滤": "濾", "滥": "濫", "滩": "灘", "潜": "潛", "灭": "滅", "灯": "燈", "灵": "靈", "灾": "災", "炉": "爐", "点": "點", "炼": "煉", "烁": "爍", "烃": "烴", "烟": "煙", "烧": "燒", "烫": "燙", "热": "熱", "爱": "愛", "牵": "牽", "状": "狀", "犸": "獁", "犹": "猶", "独": "獨", "狭": "狹", "狮": "獅", "猎": "獵", "猪": "豬", "猫": "貓", "猬": "蝟", "献": "獻", "环": "環", "现": "現", "电": "電", "画": "畫", "畅": "暢", "疗": "療", "疯": "瘋", "瘪": "癟", "皱": "皺", "盏": "盞", "盐": "鹽", "监": "監", "盖": "蓋", "盗": "盜", "盘": "盤", "着": "著", "矾": "礬", "矿": "礦", "码": "碼", "砖": "磚", "础": "礎", "确": "確", "碍": "礙", "碱": "鹼", "礼": "禮", "离": "離", "秆": "稈", "种": "種", "积": "積", "称": "稱", "税": "稅", "稳": "穩", "穷": "窮", "窝": "窩", "竖": "豎", "竞": "競", "笔": "筆", "笼": "籠", "筑": "築", "筛": "篩", "筹": "籌", "签": "籤", "简": "簡", "篮": "籃", "类": "類", "粪": "糞", "粮": "糧", "紧": "緊", "纠": "糾", "红": "紅", "纤": "纖", "约": "約", "级": "級", "纪": "紀", "纬": "緯", "纯": "純", "纲": "綱", "纳": "納", "纵": "縱", "纸": "紙", "纹": "紋", "纺": "紡", "线": "線", "练": "練", "组": "組", "细": "細", "织": "織", "终": "終", "绍": "紹", "绎": "繹", "经": "經", "绑": "綁", "绒": "絨", "结": "結", "绕": "繞", "绘": "繪", "给": "給", "络": "絡", "绝": "絕", "统": "統", "继": "繼", "绩": "績", "绪": "緒", "续": "續", "绳": "繩", "维": "維", "绸": "綢", "综": "綜", "绽": "綻", "绿": "綠", "缓": "緩", "编": "編", "缘": "緣", "缚": "縛", "缝": "縫", "缠": "纏", "缩": "縮", "缬": "纈", "网": "網", "罗": "羅", "罚": "罰", "羟": "羥", "耸": "聳", "职": "職", "联": "聯", "聪": "聰", "肠": "腸", "肤": "膚", "胀": "脹", "胁": "脅", "胆": "膽", "胜": "勝", "胶": "膠", "脉": "脈", "脏": "髒", "脑": "腦", "脚": "腳", "脱": "脫", "脸": "臉", "腾": "騰", "舱": "艙", "艺": "藝", "节": "節", "苏": "蘇", "苹": "蘋", "范": "範", "茎": "莖", "荐": "薦", "荚": "莢", "荡": "蕩", "荣": "榮", "荫": "蔭", "药": "藥", "莱": "萊", "获": "獲", "莹": "瑩", "萝": "蘿", "萤": "螢", "营": "營", "萨": "薩", "葱": "蔥", "蓝": "藍", "蕴": "蘊", "藓": "蘚", "虑": "慮", "虚": "虛", "虫": "蟲", "虽": "雖", "虾": "蝦", "蚁": "蟻", "蚂": "螞", "蜕": "蛻", "衔": "銜", "补": "補", "袜": "襪", "装": "裝", "见": "見", "观": "觀", "规": "規", "觅": "覓", "视": "視", "览": "覽", "觉": "覺", "触": "觸", "计": "計", "订": "訂", "认": "認", "讨": "討", "让": "讓", "训": "訓", "议": "議", "记": "記", "讲": "講", "许": "許", "论": "論", "设": "設", "访": "訪", "诀": "訣", "证": "證", "评": "評", "识": "識", "诉": "訴", "诊": "診", "词": "詞", "译": "譯", "试": "試", "诗": "詩", "诚": "誠", "话": "話", "诞": "誕", "该": "該", "详": "詳", "语": "語", "误": "誤", "诱": "誘", "说": "說", "请": "請", "诺": "諾", "读": "讀", "课": "課", "谁": "誰", "调": "調", "谎": "謊", "谐": "諧", "谓": "謂", "谜": "謎", "谢": "謝", "谣": "謠", "谨": "謹", "谱": "譜", "贝": "貝", "负": "負", "贡": "貢", "责": "責", "败": "敗", "账": "帳", "货": "貨", "质": "質", "贪": "貪", "购": "購", "贯": "貫", "贴": "貼", "贵": "貴", "贷": "貸", "费": "費", "资": "資", "赋": "賦", "赌": "賭", "赏": "賞", "赖": "賴", "赘": "贅", "赚": "賺", "赛": "賽", "赞": "贊", "赢": "贏", "赵": "趙", "赶": "趕", "趋": "趨", "跃": "躍", "践": "踐", "跷": "蹺", "踪": "蹤", "车": "車", "轨": "軌", "转": "轉", "轭": "軛", "轮": "輪", "软": "軟", "轰": "轟", "轴": "軸", "轻": "輕", "载": "載", "较": "較", "辅": "輔", "辉": "輝", "辐": "輻", "辑": "輯", "输": "輸", "边": "邊", "辽": "遼", "达": "達", "迁": "遷", "过": "過", "迈": "邁", "运": "運", "还": "還", "这": "這", "进": "進", "远": "遠", "违": "違", "连": "連", "迹": "跡", "适": "適", "选": "選", "递": "遞", "逻": "邏", "遗": "遺", "遥": "遙", "邮": "郵", "邻": "鄰", "酱": "醬", "采": "採", "释": "釋", "里": "裡", "鉴": "鑑", "针": "針", "钉": "釘", "钝": "鈍", "钟": "鍾", "钠": "鈉", "钢": "鋼", "钥": "鑰", "钩": "鉤", "钮": "鈕", "钱": "錢", "钳": "鉗", "钻": "鑽", "钾": "鉀", "铁": "鐵", "铃": "鈴", "铅": "鉛", "铛": "鐺", "铜": "銅", "铝": "鋁", "铭": "銘", "铰": "鉸", "铲": "鏟", "银": "銀", "铺": "鋪", "链": "鏈", "销": "銷", "锁": "鎖", "锅": "鍋", "锈": "鏽", "锋": "鋒", "锐": "銳", "错": "錯", "锚": "錨", "锤": "錘", "锥": "錐", "键": "鍵", "锯": "鋸", "镀": "鍍", "镇": "鎮", "镜": "鏡", "镶": "鑲", "长": "長", "门": "門", "闪": "閃", "闭": "閉", "问": "問", "闯": "闖", "闰": "閏", "闲": "閒", "间": "間", "闸": "閘", "闻": "聞", "阀": "閥", "阁": "閣", "阅": "閱", "阈": "閾", "阑": "闌", "阔": "闊", "队": "隊", "阳": "陽", "阴": "陰", "阵": "陣", "阶": "階", "际": "際", "陆": "陸", "险": "險", "随": "隨", "隐": "隱", "难": "難", "雇": "僱", "雏": "雛", "雾": "霧", "霭": "靄", "静": "靜", "韦": "韋", "韧": "韌", "页": "頁", "顶": "頂", "项": "項", "顺": "順", "须": "須", "顾": "顧", "颁": "頒", "预": "預", "领": "領", "频": "頻", "颗": "顆", "题": "題", "颜": "顏", "额": "額", "颠": "顛", "风": "風", "飘": "飄", "飙": "飆", "飞": "飛", "饥": "飢", "饭": "飯", "饮": "飲", "饰": "飾", "饱": "飽", "饵": "餌", "饼": "餅", "饿": "餓", "馆": "館", "馈": "饋", "馏": "餾", "马": "馬", "驯": "馴", "驰": "馳", "驱": "驅", "驳": "駁", "驶": "駛", "驻": "駐", "驼": "駝", "驾": "駕", "驿": "驛", "骆": "駱", "验": "驗", "骑": "騎", "骗": "騙", "骤": "驟", "髅": "髏", "鱼": "魚", "鱿": "魷", "鲁": "魯", "鲜": "鮮", "鲨": "鯊", "鲸": "鯨", "鳃": "鰓", "鳄": "鱷", "鳞": "鱗", "鸟": "鳥", "鸡": "雞", "鸭": "鴨", "鸮": "鴞", "鸽": "鴿", "鹅": "鵝", "鹉": "鵡", "鹦": "鸚", "鹰": "鷹", "麦": "麥", "黄": "黃", "齐": "齊", "齿": "齒", "龄": "齡", "龙": "龍", "龟": "龜"};
var WORDS={"课件": "課程", "软件": "軟體", "网络": "網路", "屏幕": "螢幕", "鼠标": "滑鼠", "点击": "點選", "菜单": "選單", "文件": "檔案", "数据": "資料", "信息": "資訊", "保存": "儲存", "加载": "載入", "链接": "連結", "登录": "登入", "用户": "使用者", "界面": "介面", "程序": "程式", "质量": "品質", "支持": "支援", "内存": "記憶體", "打印": "列印", "设置": "設定", "默认": "預設", "视频": "影片", "初中": "國中", "小学": "國小", "乐园": "樂園", "搜索": "搜尋", "缓存": "快取", "离线": "離線", "本机": "本機", "编程": "程式設計", "代码": "程式碼", "变量": "變數", "函数": "函數", "循环": "迴圈", "数组": "陣列", "字符串": "字串", "对象": "物件", "随机": "隨機", "概率": "機率", "实验": "實驗", "观察": "觀察", "测量": "測量", "温度": "溫度", "压力": "壓力", "速度": "速度", "距离": "距離", "角度": "角度", "长度": "長度", "面积": "面積", "体积": "體積", "重量": "重量", "时间": "時間", "开始": "開始", "结束": "結束", "继续": "繼續", "暂停": "暫停", "重新": "重新", "完成": "完成", "挑战": "挑戰", "关卡": "關卡", "得分": "得分", "奖励": "獎勵", "提示": "提示", "说明": "說明", "规则": "規則", "目标": "目標", "任务": "任務"};
function conv(s){if(!s)return s;for(var k in WORDS)s=s.split(k).join(WORDS[k]);var o='';for(var i=0;i<s.length;i++){var c=s[i];o+=MAP[c]||c;}return o;}
function walk(n){if(n.nodeType===3){var v=conv(n.nodeValue);if(v!==n.nodeValue)n.nodeValue=v;return;}if(n.nodeType!==1)return;if(n.tagName==='SCRIPT'||n.tagName==='STYLE'||n.tagName==='CANVAS')return;['title','placeholder','aria-label','alt'].forEach(function(a){var v=n.getAttribute&&n.getAttribute(a);if(v){var x=conv(v);if(x!==v)n.setAttribute(a,x);}});for(var i=0;i<n.childNodes.length;i++)walk(n.childNodes[i]);}
function run(){try{document.title=conv(document.title);walk(document.body);}catch(e){}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run);else run();
try{new MutationObserver(function(ms){ms.forEach(function(mu){mu.addedNodes.forEach(function(n){walk(n);});if(mu.type==='characterData')walk(mu.target);});}).observe(document.documentElement,{childList:true,subtree:true,characterData:true});}catch(e){}
})();
