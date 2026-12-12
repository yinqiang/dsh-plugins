/**
 * Next-festival badge and its own plugin-page setting.
 *
 * Two slots, one bundle:
 *
 *   - `shell.overlay` (its own list entry): an independent floating badge
 *     with the next festival for the chosen region, its date, and the days
 *     left. `conversation.header.leading` is a single slot already owned by
 *     dsh-solar-term, so this plugin never registers there: the two plugins
 *     render independently and cannot displace each other.
 *   - `plugins.bundle.config` (keyed by the package name): "Festival region",
 *     shown on this bundle's own page in the sidebar Plugins panel. The page
 *     declares that slot only while it is open, so ctx.slots.inject waits.
 *
 * Everything is local. Fixed, lunar, Islamic, weekday, Easter and solar-term
 * dates are computed here; ethnic and religious festivals that depend on a
 * Tibetan, Dai, Tamil or observational calendar use a published year table and
 * are marked approximate. The region choice lives in localStorage, shared by
 * the two components through a tiny external store.
 *
 * The bundle is hand-written in the lazy-CJS shape the client module system
 * expects: loading the file only registers this factory; every side effect —
 * the stylesheet, listeners, slots — runs when the factory is materialized.
 */
window.__ModuleLoader__.load({
	id: "dsh-next-festival",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;

		//#region constants
		const PLUGIN_ID = "dsh-next-festival";
		const NS = "next-festival";
		const LEGACY_KEY = "dsh-next-festival:region";
		const REGIONS_KEY = "dsh-next-festival:regions";
		const STYLE_ID = PLUGIN_ID + "/style.css";
		const HEADER_SLOT = "conversation.header.leading";
		const CONFIG_SLOT = "plugins.bundle.config";
		const DAY_MS = 86400000;
		const UNIX_EPOCH_JD = 2440587.5;
		const J2000_JD = 2451545.0;
		const RAD = Math.PI / 180;

		const REGIONS = [
			{ id: "cn", name: "中国大陆", en: "Mainland China", zone: "Asia/Shanghai", group: "cn" },
			{ id: "hk", name: "香港", en: "Hong Kong", zone: "Asia/Hong_Kong", group: "cn" },
			{ id: "mo", name: "澳门", en: "Macau", zone: "Asia/Macau", group: "cn" },
			{ id: "tw", name: "台湾", en: "Taiwan", zone: "Asia/Taipei", group: "cn" },
			{ id: "us", name: "美国", en: "United States", zone: "America/New_York", group: "other" },
			{ id: "gb", name: "英国", en: "United Kingdom", zone: "Europe/London", group: "other" },
			{ id: "sg", name: "新加坡", en: "Singapore", zone: "Asia/Singapore", group: "other" },
			{ id: "my", name: "马来西亚", en: "Malaysia", zone: "Asia/Kuala_Lumpur", group: "other" }
		];
		const REGION_IDS = REGIONS.map(function (r) { return r.id; });
		const DEFAULT_REGIONS = ["cn"];
		const KIND_RANK = { public: 0, traditional: 1, ethnic: 2, religious: 3, term: 4 };
		const KIND_COLORS = { public: "#c94f45", traditional: "#c99a3f", ethnic: "#5f9e6e", religious: "#8a72b5" };
		//#endregion

		//#region festival data
		/**
		 * Gregorian dates for calendars we do not compute: Tibetan, Tamil,
		 * Buddhist and observational festivals, plus festival seasons whose date
		 * varies by locality. 2026/2027 entries are published official holiday
		 * dates; later years are third-party calendar estimates. Every entry is
		 * rendered as approximate with "check the official calendar" in the
		 * hover text. A missing year falls back to the festival's `fallback`
		 * rule, if any, or hides the festival rather than inventing a date.
		 *
		 * Sources: Xizang tourism bureau and Lhasa holiday notices, China Tibet
		 * News, Malaysia JPA and PM's Department HKA_2027, Singapore MOM public
		 * holidays, Taiwan Gazette; estimates from gjlysy.com, nongli.info,
		 * udaya.app and holidayfyi. See README.md for the full list.
		 */
		const TABLE_DATES = {
			losar: {
				"2026": "2026-02-18",
				"2027": "2027-02-07",
				"2028": "2028-02-26",
				"2029": "2029-02-12",
				"2030": "2030-03-05"
			},
			shoton: {
				"2026": "2026-08-12",
				"2027": "2027-08-31"
			},
			naadam: {},
			harvest: {},
			thaipusam: {
				"2026": "2026-02-01",
				"2027": "2027-01-22",
				"2028": "2028-02-09",
				"2029": "2029-01-30"
			},
			vesak: {
				"2026": "2026-05-31",
				"2027": "2027-05-20"
			},
			deepavali: {
				"2026": "2026-11-08", // official (MOM / PM's Department)
				"2027": "2027-10-28", // official
				"2028": "2028-10-17", // estimate
				"2029": "2029-11-05", // estimate
				"2030": "2030-10-26"  // estimate
			},
			hkBoxing: {
				"2026": "2026-12-26", // official: first weekday after Christmas
				"2027": "2027-12-27"  // official
			}
		};

		/* Official moon-sighting announcements override the Umm al-Qura estimate. */
		const ISLAMIC_DATES = {
			eid: { "2026": "2026-03-21", "2027": "2027-03-10" },
			adha: { "2027": "2027-05-17" }
		};

		/** Compact festival row: id, local name, English name, kind, rule, extras. */
		function f(id, name, en, kind, rule, extra) {
			return Object.assign({ id: id, name: name, en: en, kind: kind, rule: rule }, extra || {});
		}

		const FESTIVALS = {
			cn: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "春节", "Chinese New Year", "traditional", "lunar:1-1"),
				f("lantern", "元宵节", "Lantern Festival", "traditional", "lunar:1-15"),
				f("longtaitou", "二月二", "Longtaitou Festival", "traditional", "lunar:2-2"),
				f("sanyuesan", "三月三", "Zhuang Sanyuesan Festival", "ethnic", "lunar:3-3"),
				f("labour", "劳动节", "Labour Day", "public", "fixed:05-01"),
				f("dragonboat", "端午节", "Dragon Boat Festival", "traditional", "lunar:5-5"),
				f("qixi", "七夕", "Qixi Festival", "traditional", "lunar:7-7"),
				f("zhongyuan", "中元节", "Ghost Festival", "traditional", "lunar:7-15"),
				f("torch", "火把节", "Torch Festival", "ethnic", "lunar:6-24"),
				f("midautumn", "中秋节", "Mid-Autumn Festival", "traditional", "lunar:8-15"),
				f("national", "国庆节", "National Day", "public", "fixed:10-01"),
				f("chongyang", "重阳节", "Double Ninth Festival", "traditional", "lunar:9-9"),
				f("laba", "腊八节", "Laba Festival", "traditional", "lunar:12-8"),
				f("eve", "除夕", "Chinese New Year's Eve", "traditional", "lunarEve"),
				f("eid", "开斋节", "Eid al-Fitr", "ethnic", "islamic:10-1", { years: ISLAMIC_DATES.eid, approx: false }),
				f("adha", "古尔邦节", "Eid al-Adha", "ethnic", "islamic:12-10", { years: ISLAMIC_DATES.adha, approx: false }),
				f("losar", "藏历新年", "Tibetan New Year (Losar)", "ethnic", "table", { years: TABLE_DATES.losar, approx: true }),
				f("water", "泼水节", "Water-Sprinkling Festival", "ethnic", "fixed:04-13", { approx: true }),
				f("naadam", "那达慕", "Naadam Festival", "ethnic", "table", { years: TABLE_DATES.naadam, fallback: "fixed:07-11", approx: true }),
				f("shoton", "雪顿节", "Shoton Festival", "ethnic", "table", { years: TABLE_DATES.shoton, approx: true })
			],
			hk: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "農曆新年", "Lunar New Year", "public", "lunar:1-1"),
				f("cny2", "年初二", "Second Day of Lunar New Year", "public", "lunar:1-2"),
				f("lantern", "元宵節", "Lantern Festival", "traditional", "lunar:1-15"),
				f("tinhau", "天后誕", "Tin Hau Festival", "traditional", "lunar:3-23"),
				f("goodfriday", "耶穌受難節", "Good Friday", "public", "easter:-2"),
				f("eastermonday", "復活節星期一", "Easter Monday", "public", "easter:1"),
				f("buddha", "佛誕", "Buddha's Birthday", "public", "lunar:4-8"),
				f("cheungchau", "長洲太平清醮", "Cheung Chau Bun Festival", "traditional", "lunar:4-8"),
				f("labour", "勞動節", "Labour Day", "public", "fixed:05-01"),
				f("dragonboat", "端午節", "Tuen Ng Festival", "public", "lunar:5-5"),
				f("handover", "香港特別行政區成立紀念日", "HKSAR Establishment Day", "public", "fixed:07-01"),
				f("yulan", "盂蘭節", "Yulan Festival", "traditional", "lunar:7-15"),
				f("midautumn", "中秋節", "Mid-Autumn Festival", "traditional", "lunar:8-15"),
				f("midautumn2", "中秋節翌日", "Day after Mid-Autumn Festival", "public", "lunar:8-16"),
				f("national", "國慶日", "National Day", "public", "fixed:10-01"),
				f("chungyeung", "重陽節", "Chung Yeung Festival", "public", "lunar:9-9"),
				f("christmas", "聖誕節", "Christmas Day", "public", "fixed:12-25"),
				f("boxing", "節禮日", "Boxing Day", "public", "table", { years: TABLE_DATES.hkBoxing, fallback: "fixed:12-26", approx: false }),
				f("eve", "除夕", "Lunar New Year's Eve", "traditional", "lunarEve")
			],
			mo: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "春節", "Lunar New Year", "public", "lunar:1-1"),
				f("lantern", "元宵節", "Lantern Festival", "traditional", "lunar:1-15"),
				f("goodfriday", "耶穌受難日", "Good Friday", "public", "easter:-2"),
				f("holysat", "復活節前日", "Holy Saturday", "public", "easter:-1"),
				f("buddha", "佛誕", "Buddha's Birthday", "public", "lunar:4-8"),
				f("labour", "勞動節", "Labour Day", "public", "fixed:05-01"),
				f("dragonboat", "端午節", "Tuen Ng Festival", "public", "lunar:5-5"),
				f("midautumn2", "中秋節翌日", "Day after Mid-Autumn Festival", "public", "lunar:8-16"),
				f("chungyeung", "重陽節", "Chung Yeung Festival", "public", "lunar:9-9"),
				f("national", "國慶日", "National Day", "public", "fixed:10-01"),
				f("allsouls", "追思節", "All Souls' Day", "public", "fixed:11-02"),
				f("immaculate", "聖母無原罪瞻禮", "Feast of the Immaculate Conception", "public", "fixed:12-08"),
				f("msar", "澳門特別行政區成立紀念日", "Macao SAR Establishment Day", "public", "fixed:12-20"),
				f("christmas", "聖誕節", "Christmas Day", "public", "fixed:12-25"),
				f("eve", "除夕", "Lunar New Year's Eve", "traditional", "lunarEve")
			],
			tw: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "春節", "Lunar New Year", "public", "lunar:1-1"),
				f("lantern", "元宵燈節", "Lantern Festival", "traditional", "lunar:1-15"),
				f("tianchuan", "天穿日", "Tianchuan Day", "ethnic", "lunar:1-20"),
				f("peace", "和平紀念日", "Peace Memorial Day", "public", "fixed:02-28"),
				f("labour", "勞動節", "Labour Day", "public", "fixed:05-01"),
				f("mazu", "媽祖誕辰", "Mazu's Birthday", "traditional", "lunar:3-23"),
				f("children", "兒童節", "Children's Day", "public", "fixed:04-04"),
				f("dragonboat", "端午節", "Dragon Boat Festival", "public", "lunar:5-5"),
				f("zhongyuan", "中元普渡", "Ghost Festival", "traditional", "lunar:7-15"),
				f("midautumn", "中秋節", "Mid-Autumn Festival", "public", "lunar:8-15"),
				f("indigenous", "原住民族日", "Indigenous Peoples' Day", "ethnic", "fixed:08-01"),
				f("teachers", "教師節", "Teachers' Day / Confucius' Birthday", "public", "fixed:09-28"),
				f("harvest", "原住民族豐年祭", "Indigenous Harvest Festival", "ethnic", "table", { years: TABLE_DATES.harvest, fallback: "fixed:07-15", approx: true }),
				f("double10", "雙十節", "Double Tenth Day", "public", "fixed:10-10"),
				f("retrocession", "臺灣光復節", "Taiwan Retrocession Day", "traditional", "fixed:10-25"),
				f("constitution", "行憲紀念日", "Constitution Day", "public", "fixed:12-25"),
				f("eve", "除夕", "Lunar New Year's Eve", "public", "lunarEve")
			],
			us: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("mlk", "马丁·路德·金纪念日", "Martin Luther King Jr. Day", "public", "nth:1:1:3"),
				f("presidents", "总统日", "Presidents' Day", "public", "nth:2:1:3"),
				f("stpatrick", "圣帕特里克节", "St. Patrick's Day", "traditional", "fixed:03-17"),
				f("easter", "复活节", "Easter Sunday", "religious", "easter:0"),
				f("mother", "母亲节", "Mother's Day", "traditional", "nth:5:0:2"),
				f("memorial", "阵亡将士纪念日", "Memorial Day", "public", "nth:5:1:-1"),
				f("juneteenth", "六月节", "Juneteenth", "public", "fixed:06-19"),
				f("independence", "独立日", "Independence Day", "public", "fixed:07-04"),
				f("father", "父亲节", "Father's Day", "traditional", "nth:6:0:3"),
				f("labor", "劳动节", "Labor Day", "public", "nth:9:1:1"),
				f("columbus", "哥伦布日", "Columbus Day", "public", "nth:10:1:2"),
				f("halloween", "万圣节前夜", "Halloween", "traditional", "fixed:10-31"),
				f("veterans", "退伍军人节", "Veterans Day", "public", "fixed:11-11"),
				f("thanksgiving", "感恩节", "Thanksgiving Day", "public", "nth:11:4:4"),
				f("christmas", "圣诞节", "Christmas Day", "public", "fixed:12-25"),
				f("nye", "跨年夜", "New Year's Eve", "traditional", "fixed:12-31")
			],
			gb: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("mothering", "母亲节", "Mothering Sunday", "traditional", "easter:-21"),
				f("goodfriday", "耶稣受难日", "Good Friday", "public", "easter:-2"),
				f("easter", "复活节", "Easter Sunday", "religious", "easter:0"),
				f("eastermonday", "复活节星期一", "Easter Monday", "public", "easter:1"),
				f("stgeorge", "圣乔治日", "St George's Day", "traditional", "fixed:04-23"),
				f("earlymay", "五月初银行假日", "Early May Bank Holiday", "public", "nth:5:1:1"),
				f("spring", "春季银行假日", "Spring Bank Holiday", "public", "nth:5:1:-1"),
				f("father", "父亲节", "Father's Day", "traditional", "nth:6:0:3"),
				f("summer", "夏季银行假日", "Summer Bank Holiday", "public", "nth:8:1:-1"),
				f("halloween", "万圣节前夜", "Halloween", "traditional", "fixed:10-31"),
				f("bonfire", "篝火之夜", "Bonfire Night", "traditional", "fixed:11-05"),
				f("remembrance", "國殤紀念日", "Remembrance Sunday", "traditional", "nth:11:0:2"),
				f("christmas", "圣诞节", "Christmas Day", "public", "fixed:12-25"),
				f("boxing", "节礼日", "Boxing Day", "public", "fixed:12-26"),
				f("nye", "跨年夜", "New Year's Eve", "traditional", "fixed:12-31")
			],
			sg: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "农历新年", "Chinese New Year", "public", "lunar:1-1"),
				f("cny2", "农历新年初二", "Chinese New Year (Day 2)", "public", "lunar:1-2"),
				f("thaipusam", "大宝森节", "Thaipusam", "religious", "table", { years: TABLE_DATES.thaipusam, approx: true }),
				f("eid", "开斋节", "Hari Raya Puasa", "public", "islamic:10-1", { years: ISLAMIC_DATES.eid, approx: false }),
				f("goodfriday", "耶稣受难日", "Good Friday", "public", "easter:-2"),
				f("labour", "劳动节", "Labour Day", "public", "fixed:05-01"),
				f("vesak", "卫塞节", "Vesak Day", "public", "table", { years: TABLE_DATES.vesak, fallback: "lunar:4-15", approx: true }),
				f("zhongyuan", "中元节", "Hungry Ghost Festival", "traditional", "lunar:7-15"),
				f("national", "国庆日", "National Day", "public", "fixed:08-09"),
				f("midautumn", "中秋节", "Mid-Autumn Festival", "traditional", "lunar:8-15"),
				f("deepavali", "屠妖节", "Deepavali", "public", "table", { years: TABLE_DATES.deepavali, approx: true }),
				f("christmas", "圣诞节", "Christmas Day", "public", "fixed:12-25")
			],
			my: [
				f("ny", "元旦", "New Year's Day", "public", "fixed:01-01"),
				f("cny", "农历新年", "Chinese New Year", "public", "lunar:1-1"),
				f("cny2", "农历新年初二", "Chinese New Year (Day 2)", "public", "lunar:1-2"),
				f("thaipusam", "大宝森节", "Thaipusam", "religious", "table", { years: TABLE_DATES.thaipusam, approx: true }),
				f("eid", "开斋节", "Hari Raya Aidilfitri", "public", "islamic:10-1", { years: ISLAMIC_DATES.eid, approx: false }),
				f("labour", "劳动节", "Labour Day", "public", "fixed:05-01"),
				f("wesak", "卫塞节", "Wesak Day", "public", "table", { years: TABLE_DATES.vesak, fallback: "lunar:4-15", approx: true }),
				f("agong", "最高元首诞辰", "Agong's Birthday", "public", "nth:6:1:1"),
				f("haji", "哈芝节", "Hari Raya Haji", "public", "islamic:12-10", { years: ISLAMIC_DATES.adha, approx: false }),
				f("muharram", "伊斯兰历新年", "Awal Muharram", "public", "islamic:1-1"),
				f("maulidur", "先知诞辰", "Prophet Muhammad's Birthday", "public", "islamic:3-12"),
				f("nuzul", "可蘭經降世日", "Nuzul Al-Quran", "public", "islamic:9-17"),
				f("merdeka", "国庆日", "National Day", "public", "fixed:08-31"),
				f("malaysia", "马来西亚日", "Malaysia Day", "public", "fixed:09-16"),
				f("midautumn", "中秋节", "Mid-Autumn Festival", "traditional", "lunar:8-15"),
				f("deepavali", "屠妖节", "Deepavali", "public", "table", { years: TABLE_DATES.deepavali, approx: true }),
				f("christmas", "圣诞节", "Christmas Day", "public", "fixed:12-25")
			]
		};
		//#endregion

		//#region calendar
		//#region solar terms
		/** TT − UT in seconds; flat enough around the 2020s for minute accuracy. */
		const DELTA_T = 69;
		/** Mean solar motion, degrees per day, used as the Newton step size. */
		const SUN_SPEED = 0.9856473;
		/** @param jd - Julian Day (UTC). @returns milliseconds since the Unix epoch. */
		function jdToMillis(jd) { return (jd - UNIX_EPOCH_JD) * DAY_MS; }
		/** @param millis - milliseconds since the Unix epoch. @returns the Julian Day. */
		function millisToJd(millis) { return millis / DAY_MS + UNIX_EPOCH_JD; }
		/** VSOP87D Earth heliocentric longitude, Meeus Table 32.a; amplitudes are 1e-8 rad. */
		const VSOP_L = [
			[[175347046,0,0],[3341656,4.6692568,6283.07585],[34894,4.6261,12566.1517],[3497,2.7441,5753.3849],
			 [3418,2.8289,3.5231],[3136,3.6277,77713.7715],[2676,4.4181,7860.4194],[2343,6.1352,3930.2097],
			 [1324,0.7425,11506.7698],[1273,2.0371,529.691],[1199,1.1096,1577.3435],[990,5.233,5884.927],
			 [902,2.045,26.298],[857,3.508,398.149],[780,1.179,5223.694],[753,2.533,5507.553],
			 [505,4.583,18849.228],[492,4.205,775.523],[357,2.92,0.067],[317,5.849,11790.629],
			 [284,1.899,796.298],[271,0.315,10977.079],[243,0.345,5486.778],[206,4.806,2544.314],
			 [205,1.869,5573.143],[202,2.458,6069.777],[156,0.833,213.299],[132,3.411,2942.463],
			 [126,1.083,20.775],[115,0.645,0.98],[103,0.636,4694.003],[102,0.976,15720.839],
			 [102,4.267,7.114],[99,6.21,2146.17],[98,0.68,155.42],[86,5.98,161000.69],
			 [85,1.3,6275.96],[85,3.67,71430.7],[80,1.81,17260.15],[79,3.04,12036.46],
			 [75,1.76,5088.63],[74,3.5,3154.69],[74,4.68,801.82],[70,0.83,9437.76],
			 [62,3.98,8827.39],[61,1.82,7084.9],[57,2.78,6286.6],[56,4.39,14143.5],
			 [56,3.47,6279.55],[52,0.19,12139.55],[52,1.33,1748.02],[51,0.28,5856.48],
			 [49,0.49,1194.45],[41,5.37,8429.24],[41,2.4,19651.05],[39,6.17,10447.39],
			 [37,6.04,10213.29],[37,2.57,1059.38],[36,1.71,2352.87],[36,1.78,6812.77],
			 [33,0.59,17789.85],[30,0.44,83996.85],[30,2.74,1349.87],[25,3.16,4690.48]],
			[[628331966747,0,0],[206059,2.678235,6283.07585],[4303,2.6351,12566.1517],[425,1.59,3.523],
			 [119,5.796,26.298],[109,2.966,1577.344],[93,2.59,18849.23],[72,1.14,529.69],
			 [68,1.87,398.15],[67,4.41,5507.55],[59,2.89,5223.69],[56,2.17,155.42],
			 [45,0.4,796.3],[36,0.47,775.52],[29,2.65,7.11],[21,5.34,0.98],
			 [19,1.85,5486.78],[19,4.97,213.3],[17,2.99,6275.96],[16,0.03,2544.31],
			 [16,1.43,2146.17],[15,1.21,10977.08],[12,2.83,1748.02],[12,3.26,5088.63],
			 [12,5.27,1194.45],[12,2.08,4694],[11,0.77,553.57],[10,1.3,6286.6],
			 [10,4.24,1349.87],[9,2.7,242.73],[9,5.64,951.72],[8,5.3,2352.87],
			 [6,2.65,9437.76],[6,4.67,4690.48]],
			[[52919,0,0],[8720,1.0721,6283.0758],[309,0.867,12566.152],[27,0.05,3.52],
			 [16,5.19,26.3],[16,3.68,155.42],[10,0.76,18849.23],[9,2.06,77713.77],
			 [7,0.83,775.52],[5,4.66,1577.34],[4,1.03,7.11],[4,3.44,5573.14],
			 [3,5.14,796.3],[3,6.05,5507.55],[3,1.19,242.73],[3,6.12,529.69],
			 [3,0.31,398.15],[3,2.28,553.57],[2,4.38,5223.69],[2,3.75,0.98]],
			[[289,5.844,6283.076],[35,0,0],[17,5.49,12566.15],[3,5.2,155.42],
			 [1,4.72,3.52],[1,5.3,18849.23],[1,5.97,242.73]],
			[[114,3.142,0],[8,4.13,6283.08],[1,3.84,12566.15]],
			[[1,3.14,0]]
		];
		/** The 24 terms in ecliptic-longitude order, starting at 315° (立春). */
		const TERMS = [
			{ deg: 315, zh: "立春", en: "Start of Spring" },
			{ deg: 330, zh: "雨水", en: "Rain Water" },
			{ deg: 345, zh: "惊蛰", en: "Awakening of Insects" },
			{ deg: 0,   zh: "春分", en: "Spring Equinox" },
			{ deg: 15,  zh: "清明", en: "Pure Brightness" },
			{ deg: 30,  zh: "谷雨", en: "Grain Rain" },
			{ deg: 45,  zh: "立夏", en: "Start of Summer" },
			{ deg: 60,  zh: "小满", en: "Grain Buds" },
			{ deg: 75,  zh: "芒种", en: "Grain in Ear" },
			{ deg: 90,  zh: "夏至", en: "Summer Solstice" },
			{ deg: 105, zh: "小暑", en: "Minor Heat" },
			{ deg: 120, zh: "大暑", en: "Major Heat" },
			{ deg: 135, zh: "立秋", en: "Start of Autumn" },
			{ deg: 150, zh: "处暑", en: "End of Heat" },
			{ deg: 165, zh: "白露", en: "White Dew" },
			{ deg: 180, zh: "秋分", en: "Autumn Equinox" },
			{ deg: 195, zh: "寒露", en: "Cold Dew" },
			{ deg: 210, zh: "霜降", en: "Frost Descent" },
			{ deg: 225, zh: "立冬", en: "Start of Winter" },
			{ deg: 240, zh: "小雪", en: "Minor Snow" },
			{ deg: 255, zh: "大雪", en: "Major Snow" },
			{ deg: 270, zh: "冬至", en: "Winter Solstice" },
			{ deg: 285, zh: "小寒", en: "Minor Cold" },
			{ deg: 300, zh: "大寒", en: "Major Cold" }
		];
		/** Accent colours per season, keyed by the term index. */
		const SEASON_COLORS = ["#5f9e6e", "#c99a3f", "#c9713f", "#5c86a8"];
		const SEASON_NAMES = ["spring", "summer", "autumn", "winter"];
		/** @param terms - one VSOP87 series block. @param tau - Julian millennia from J2000.0. @returns the block's radians. */
		function vsopSum(terms, tau) {
			let total = 0;
			for (let i = 0; i < terms.length; i += 1) {
				const term = terms[i];
				total += term[0] * Math.cos(term[1] + term[2] * tau);
			}
			return total;
		}

		/**
		 * Apparent geocentric longitude of the Sun for a Julian Day in TT.
		 * @param jd - Julian Day on the TT scale.
		 * @returns degrees in [0, 360), true equinox of date.
		 */
		function sunLongitude(jd) {
			const tau = (jd - 2451545) / 365250;
			let longitude = 0;
			for (let i = VSOP_L.length - 1; i >= 0; i -= 1) {
				longitude = longitude * tau + vsopSum(VSOP_L[i], tau);
			}
			longitude = (longitude / 1e8) / RAD + 180;
			const centuries = tau * 10;
			const omega = (125.04452 - 1934.136261 * centuries) * RAD;
			const meanSun = (280.4665 + 36000.7698 * centuries) * RAD;
			const meanMoon = (218.3165 + 481267.8813 * centuries) * RAD;
			const nutation = -17.2 * Math.sin(omega) - 1.32 * Math.sin(2 * meanSun)
				- 0.23 * Math.sin(2 * meanMoon) + 0.21 * Math.sin(2 * omega);
			const aberration = -20.4898 / 1.000001018;
			const frame = -0.09033;
			return norm360(longitude + (nutation + aberration + frame) / 3600);
		}

		/**
		 * Solve the instant when the Sun's apparent longitude equals a target.
		 * @param target - target longitude in degrees.
		 * @param guess - Julian Day near the answer.
		 * @returns the Julian Day on the TT scale.
		 */
		function solveLongitude(target, guess) {
			let jd = guess;
			for (let step = 0; step < 10; step += 1) {
				let delta = sunLongitude(jd) - target;
				delta = ((delta + 180) % 360 + 360) % 360 - 180;
				const shift = delta / SUN_SPEED;
				jd -= shift;
				if (Math.abs(shift) < 1e-7) break;
			}
			return jd;
		}

		/** @param deg - the term's ecliptic longitude. @returns its index in TERMS. */
		function termIndex(deg) {
			return Math.round(norm360(deg - 315) / 15) % 24;
		}

		/** @param millis - local wall-clock instant in milliseconds. @returns the local calendar-day number. */
		function localDay(millis) {
			const date = new Date(millis);
			return Math.floor((millis - date.getTimezoneOffset() * 60000) / DAY_MS);
		}

		/**
		 * Current term, next term, and the local-day countdown between them.
		 * @param millis - the instant to describe.
		 * @returns current and next term records with their Date instants.
		 */
		function termWindow(millis) {
			const jdNow = millisToJd(millis);
			const lambda = sunLongitude(jdNow);
			const current = TERMS[termIndex(Math.floor(lambda / 15) * 15)];
			const next = TERMS[(termIndex(current.deg) + 1) % 24];
			const currentJd = solveLongitude(current.deg, jdNow - 1);
			const nextJd = solveLongitude(next.deg, jdNow + 14);
			const currentAt = jdToMillis(currentJd) - DELTA_T * 1000;
			const nextAt = jdToMillis(nextJd) - DELTA_T * 1000;
			return {
				current,
				next,
				currentAt,
				nextAt,
				season: Math.floor(termIndex(current.deg) / 6),
				days: localDay(nextAt) - localDay(millis),
				progress: Math.max(0, Math.min(1, (millis - currentAt) / Math.max(1, nextAt - currentAt)))
			};
		}
		/** Local calendar day of one solar term in a Gregorian year, from VSOP87D. */
		function termDay(year, index, zone) {
			const term = TERMS[index];
			if (term === undefined) return null;
			let dayOfYear = 355 + (index - 21) * 15.22;
			while (dayOfYear > 366) dayOfYear -= 365.2422;
			const guess = (Date.UTC(year, 0, 1, 12) + (dayOfYear - 1) * DAY_MS) / DAY_MS + UNIX_EPOCH_JD;
			const jd = solveLongitude(term.deg, guess);
			return zoneDay(zone, jdToMillis(jd) - DELTA_T * 1000);
		}
		/** @param term - a TERMS entry. @param locale - active language tag. @returns the displayed name. */
		function termName(term, locale) {
			return locale.indexOf("zh") === 0 ? term.zh : term.en;
		}

		/** @param millis - an instant. @param locale - active language tag. @returns a short local date. */
		function stamp(millis, locale) {
			try {
				return new Intl.DateTimeFormat(intlLocale(locale), {
					month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false
				}).format(new Date(millis));
			} catch (error) {
				return new Date(millis).toLocaleString();
			}
		}
		/** @returns the UTC offset label, such as UTC+08:00. */
		function offsetLabel() {
			const minutes = -new Date().getTimezoneOffset();
			const sign = minutes < 0 ? "-" : "+";
			const absolute = Math.abs(minutes);
			return "UTC" + sign + String(Math.floor(absolute / 60)).padStart(2, "0") + ":" + String(absolute % 60).padStart(2, "0");
		}
		/** The 24 solar terms join every region's festival candidates. */
		const TERM_FESTIVALS = TERMS.map(function (term, index) {
			return {
				id: "term" + index,
				name: term.zh,
				en: term.en,
				kind: "term",
				rule: "term:" + index,
				season: Math.floor(index / 6)
			};
		});
		//#endregion
		const zoneFormatters = new Map();
		const calendarCache = new Map();
		const yearCache = new Map();

		function pad2(n) { return String(n).padStart(2, "0"); }
		function key(y, m, d) { return y + "-" + pad2(m) + "-" + pad2(d); }
		function fromKey(s) {
			const parts = String(s).split("-");
			return { y: Number(parts[0]), m: Number(parts[1]), d: Number(parts[2]) };
		}
		function dayOf(s) {
			const p = fromKey(s);
			return Math.floor(Date.UTC(p.y, p.m - 1, p.d) / DAY_MS);
		}
		function addDays(s, n) {
			return new Date((dayOf(s) + n) * DAY_MS).toISOString().slice(0, 10);
		}
		function norm360(v) {
			const wrapped = v % 360;
			return wrapped < 0 ? wrapped + 360 : wrapped;
		}

		/** The local calendar day in an IANA zone, as YYYY-MM-DD. */
		function zoneDay(zone, millis) {
			try {
				let fmt = zoneFormatters.get(zone);
				if (fmt === undefined) {
					fmt = new Intl.DateTimeFormat("en-CA", {
						timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit"
					});
					zoneFormatters.set(zone, fmt);
				}
				const parts = fmt.formatToParts(new Date(millis));
				const value = {};
				for (const part of parts) if (part.type !== "literal") value[part.type] = part.value;
				return key(Number(value.year), Number(value.month), Number(value.day));
			} catch (error) {
				const d = new Date(millis);
				return key(d.getFullYear(), d.getMonth() + 1, d.getDate());
			}
		}

		/**
		 * Map non-leap calendar month-day to its Gregorian date inside one
		 * Gregorian year. Leap Chinese months are reported as "6bis" and are
		 * skipped, so a festival is never celebrated twice in a leap year.
		 */
		function buildCalendarMap(year, calendar, timeZone) {
			const cacheKey = calendar + ":" + timeZone + ":" + year;
			if (calendarCache.has(cacheKey)) return calendarCache.get(cacheKey);
			let fmt;
			try {
				fmt = new Intl.DateTimeFormat("en-u-ca-" + calendar, {
					timeZone: timeZone, month: "numeric", day: "numeric"
				});
			} catch (error) {
				calendarCache.set(cacheKey, null);
				return null;
			}
			const map = {};
			const start = Date.UTC(year, 0, 1, 12);
			const daysInYear = Math.round((Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS);
			for (let i = 0; i < daysInYear; i += 1) {
				const millis = start + i * DAY_MS;
				const parts = fmt.formatToParts(new Date(millis));
				let month = "";
				let day = "";
				for (const part of parts) {
					if (part.type === "month") month = part.value;
					else if (part.type === "day") day = part.value;
				}
				if (month.indexOf("bis") !== -1 || month === "" || day === "") continue;
				const m = Number(month);
				const d = Number(day);
				if (!Number.isFinite(m) || !Number.isFinite(d)) continue;
				const id = m + "-" + d;
				if (map[id] === undefined) map[id] = new Date(millis).toISOString().slice(0, 10);
			}
			calendarCache.set(cacheKey, map);
			return map;
		}

		/** Gregorian (Western) Easter, Meeus/Jones/Butcher algorithm. */
		function easter(year) {
			const a = year % 19;
			const b = Math.floor(year / 100);
			const c = year % 100;
			const d = Math.floor(b / 4);
			const e = b % 4;
			const g = Math.floor((b + 8) / 25);
			const h2 = Math.floor((b - g + 1) / 3);
			const i = (19 * a + b - d - h2 + 15) % 30;
			const j = Math.floor(c / 4);
			const k = c % 4;
			const l = (32 + 2 * e + 2 * j - i - k) % 7;
			const m = Math.floor((a + 11 * i + 22 * l) / 451);
			const offset = i + l - 7 * m + 114;
			return key(year, Math.floor(offset / 31), (offset % 31) + 1);
		}

		/** Nth (or last, nth = -1) weekday of a month; weekday 0 = Sunday. */
		function nthWeekday(year, month, weekday, nth) {
			if (nth > 0) {
				const first = 1 + ((weekday - new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 7) % 7);
				const day = first + (nth - 1) * 7;
				return day <= new Date(Date.UTC(year, month, 0)).getUTCDate() ? key(year, month, day) : null;
			}
			const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
			const back = (new Date(Date.UTC(year, month - 1, last)).getUTCDay() - weekday + 7) % 7;
			return key(year, month, last - back);
		}

		/** Resolve one festival's rule for a Gregorian year. */
		function dateFor(festival, year, zone, allowFallback) {
			/* A published official date (moon sighting, government calendar) beats any rule. */
			const published = festival.years && festival.years[String(year)];
			if (typeof published === "string" && published !== "") {
				return { date: published, approx: festival.approx !== false };
			}
			const rule = festival.rule;
			const parts = rule.split(":");
			const kind = parts[0];
			if (kind === "fixed") {
				const md = parts[1].split("-");
				return { date: key(year, Number(md[0]), Number(md[1])), approx: false };
			}
			if (kind === "lunar") {
				const map = buildCalendarMap(year, "chinese", "Asia/Shanghai");
				const date = map === null ? undefined : map[parts[1]];
				return date === undefined ? null : { date: date, approx: false };
			}
			if (kind === "lunarEve") {
				const map = buildCalendarMap(year, "chinese", "Asia/Shanghai");
				const cny = map === null ? undefined : map["1-1"];
				return cny === undefined ? null : { date: addDays(cny, -1), approx: false };
			}
			if (kind === "islamic") {
				const map = buildCalendarMap(year, "islamic-umalqura", "UTC");
				const date = map === null ? undefined : map[parts[1]];
				return date === undefined ? null : { date: date, approx: true };
			}
			if (kind === "nth") {
				const date = nthWeekday(year, Number(parts[1]), Number(parts[2]), Number(parts[3]));
				return date === null ? null : { date: date, approx: false };
			}
			if (kind === "easter") {
				return { date: addDays(easter(year), Number(parts[1])), approx: false };
			}
			if (kind === "term") {
				const date = termDay(year, Number(parts[1]), zone);
				return date === null ? null : { date: date, approx: false };
			}
			if (kind === "table") {
				const date = festival.years && festival.years[String(year)];
				if (typeof date === "string" && date !== "") return { date: date, approx: festival.approx !== false };
				if (allowFallback && typeof festival.fallback === "string") {
					const estimate = dateFor({ rule: festival.fallback }, year, zone, false);
					return estimate === null ? null : { date: estimate.date, approx: true };
				}
				return null;
			}
			return null;
		}

		/** All festival occurrences in one Gregorian year, date-ordered. */
		function expandYear(regionId, year) {
			const cacheKey = regionId + ":" + year;
			if (yearCache.has(cacheKey)) return yearCache.get(cacheKey);
			const region = REGIONS.filter(function (r) { return r.id === regionId; })[0] || REGIONS[0];
			const list = [];
			for (const festival of (FESTIVALS[regionId] || []).concat(TERM_FESTIVALS)) {
				const resolved = dateFor(festival, year, region.zone, true);
				if (resolved === null) continue;
				list.push({
					festival: festival,
					date: resolved.date,
					approx: Boolean(resolved.approx || festival.approx),
					region: region
				});
			}
			list.sort(function (a, b) {
				return a.date.localeCompare(b.date) || KIND_RANK[a.festival.kind] - KIND_RANK[b.festival.kind];
			});
			yearCache.set(cacheKey, list);
			return list;
		}

		/** Merge the selected regions' calendars and pick the soonest festival. */
		function nextFestival(regionIds, millis) {
			const ids = (Array.isArray(regionIds) ? regionIds : [regionIds])
				.filter(function (id) { return REGION_IDS.indexOf(id) !== -1; });
			const sources = (ids.length > 0 ? ids : DEFAULT_REGIONS).map(function (id) {
				return REGIONS.filter(function (r) { return r.id === id; })[0];
			});
			const candidates = [];
			for (const region of sources) {
				const today = zoneDay(region.zone, millis);
				const year = Number(today.slice(0, 4));
				const list = expandYear(region.id, year).concat(expandYear(region.id, year + 1));
				for (const entry of list) {
					if (entry.date < today) continue;
					candidates.push({
					festival: entry.festival,
					date: entry.date,
					approx: entry.approx,
					region: region,
					days: dayOf(entry.date) - dayOf(today),
					localToday: today
				});
				}
			}
			candidates.sort(function (a, b) {
				return a.days - b.days || a.date.localeCompare(b.date) ||
					KIND_RANK[a.festival.kind] - KIND_RANK[b.festival.kind];
			});
			const next = candidates[0] || null;
			return {
				regions: sources,
				next: next,
				days: next === null ? -1 : next.days,
				upcoming: candidates.slice(0, 3),
				sameDay: next === null ? [] : candidates.filter(function (e) {
					return e.date === next.date && e.days === next.days;
				})
			};
		}
		//#endregion


		//#region copy
		const COPY = {
			zh: {
				title: "下一个节日",
				region: "节日地区",
				regionDesc: "可多选国家或地区；徽标显示所有选中地区里最近的一个节日或节气，并标出它属于哪个地区。保存后立即更新。",
				selected: "已选",
				atLeastOne: "至少要保留一个地区。",
				groupCn: "中国大陆与港澳台",
				groupOther: "其它国家",
				save: "保存",
				saved: "已保存",
				savedNote: "已保存，徽标已更新。",
				unsaved: "有未保存的修改，按「保存」后生效。",
				externalNote: "设置已在其它标签页更改；未保存的修改仍保留。",
				termTitle: "当前节气",
				nextTerm: "下一节气",
				termKind: "节气",
				sameDay: "同日还有",
				localDay: "按当地日期",
				current: "当前：",
				preview: "按当前选择预览：",
				days: "天",
				inDays: "还有",
				today: "就是今天",
				approx: "约",
				approxNote: "日期为估算，以当地官方公告为准",
				kindPublic: "法定假日",
				kindTraditional: "传统节日",
				kindEthnic: "民族节日",
				kindReligious: "宗教节日",
				date: "日期",
				kind: "类别",
				regionLabel: "地区",
				timezone: "时区",
				after: "之后",
				storageNote: "选择只保存在当前浏览器，不随账号同步。",
				localOnly: "本浏览器无法保存设置，选择仅在本次会话有效。",
				none: "当前浏览器无法计算所选地区的节日日期",
				dateFormat: { month: "long", day: "numeric" }
			},
			en: {
				title: "Next festival",
				region: "Festival region",
				regionDesc: "Pick several countries or regions; the badge shows the soonest festival or solar term across them and names its region. Saving applies immediately.",
				selected: "Selected",
				atLeastOne: "Keep at least one region.",
				groupCn: "Mainland China, Hong Kong, Macau and Taiwan",
				groupOther: "Other countries",
				save: "Save",
				saved: "Saved",
				savedNote: "Saved - the badge has updated.",
				unsaved: "Unsaved changes - press Save to apply.",
				externalNote: "The setting changed in another tab; your unsaved choice is kept.",
				termTitle: "Current solar term",
				nextTerm: "Next solar term",
				termKind: "Solar term",
				sameDay: "Also on this day",
				localDay: "Local date",
				current: "Current: ",
				preview: "Preview with the current choice: ",
				days: "days",
				inDays: "in",
				today: "today",
				approx: "approx.",
				approxNote: "Approximate date - check the local official calendar",
				kindPublic: "Public holiday",
				kindTraditional: "Traditional festival",
				kindEthnic: "Ethnic festival",
				kindReligious: "Religious festival",
				date: "Date",
				kind: "Kind",
				regionLabel: "Region",
				timezone: "Time zone",
				after: "Afterwards",
				storageNote: "Saved in this browser only, not synced with your profile.",
				localOnly: "This browser cannot save the setting; it lasts for this session only.",
				none: "No festival dates can be computed in this browser",
				dateFormat: { month: "short", day: "numeric" }
			}
		};

		function activeLanguage(ctx) {
			try {
				const snapshot = ctx.locale.getSnapshot();
				const active = snapshot && (snapshot.active || snapshot.locale || snapshot.language);
				if (typeof active === "string" && active !== "") return active.toLowerCase();
			} catch (error) {}
			try {
				if (typeof navigator !== "undefined" && typeof navigator.language === "string") return navigator.language.toLowerCase();
			} catch (error) {}
			return "en";
		}
		function copyFor(locale) { return locale.indexOf("zh") === 0 ? COPY.zh : COPY.en; }
		function intlLocale(locale) { return locale.indexOf("zh") === 0 ? "zh-CN" : "en-US"; }
		function nameFor(festival, locale) { return locale.indexOf("zh") === 0 ? festival.name : festival.en; }
		function kindName(kind, locale) {
			const copy = copyFor(locale);
			return copy[kind === "public" ? "kindPublic" : kind === "traditional" ? "kindTraditional" : kind === "ethnic" ? "kindEthnic" : kind === "religious" ? "kindReligious" : "termKind"];
		}
		function shortDate(dateKey, locale) {
			const p = fromKey(dateKey);
			try {
				return new Intl.DateTimeFormat(intlLocale(locale), Object.assign({ timeZone: "UTC" }, copyFor(locale).dateFormat))
					.format(new Date(Date.UTC(p.y, p.m - 1, p.d, 12)));
			} catch (error) {
				return p.m + "/" + p.d;
			}
		}
		/** Short local date for an instant, used by the current solar-term line. */
		function shortInstant(millis, locale) {
			try {
				return new Intl.DateTimeFormat(intlLocale(locale), copyFor(locale).dateFormat).format(new Date(millis));
			} catch (error) {
				return new Date(millis).toLocaleDateString();
			}
		}
		/** Prefer the slot's locale-bound `t`, but keep the built-in copy as a fallback. */
		function translator(props, locale) {
			const copy = copyFor(locale);
			if (props && typeof props.t === "function") {
				return function (k) {
					try {
						const value = props.t(k);
						if (typeof value === "string" && value !== "" && value !== k) return value;
					} catch (error) {}
					return copy[k] || k;
				};
			}
			return function (k) { return copy[k] || k; };
		}
		//#endregion

		//#region preference store
		function cleanRegions(value) {
			if (!Array.isArray(value)) return [];
			const seen = [];
			for (const id of value) {
				if (REGION_IDS.indexOf(id) !== -1 && seen.indexOf(id) === -1) seen.push(id);
			}
			return seen;
		}
		function readRegions() {
			try {
				const raw = localStorage.getItem(REGIONS_KEY);
				if (raw !== null) {
					const parsed = cleanRegions(JSON.parse(raw));
					if (parsed.length > 0) return parsed;
				}
				const legacy = localStorage.getItem(LEGACY_KEY);
				if (legacy !== null && REGION_IDS.indexOf(legacy) !== -1) return [legacy];
			} catch (error) {}
			return DEFAULT_REGIONS.slice();
		}
		function storageWritable() {
			try {
				localStorage.setItem(REGIONS_KEY + ":probe", "1");
				localStorage.removeItem(REGIONS_KEY + ":probe");
				return true;
			} catch (error) {
				return false;
			}
		}
		function sameRegions(a, b) { return a.join(",") === b.join(","); }
		let state = { regions: readRegions(), persistent: storageWritable(), externalAt: 0 };
		let snapshot = {
			regions: state.regions,
			persistent: state.persistent,
			externalAt: state.externalAt
		};
		const listeners = new Set();
		function emit() {
			snapshot = {
				regions: state.regions,
				persistent: state.persistent,
				externalAt: state.externalAt
			};
			for (const listener of [...listeners]) listener();
		}
		function subscribe(listener) {
			listeners.add(listener);
			return function () { listeners.delete(listener); };
		}
		function getSnapshot() { return snapshot; }
		function setRegions(regions) {
			const clean = cleanRegions(regions);
			if (clean.length === 0 || sameRegions(clean, state.regions)) return;
			state.regions = clean;
			try { localStorage.setItem(REGIONS_KEY, JSON.stringify(clean)); }
			catch (error) { state.persistent = false; }
			emit();
		}
		function reloadPreference() {
			const regions = readRegions();
			if (sameRegions(regions, state.regions)) return;
			state.regions = regions;
			state.externalAt = Date.now();
			emit();
		}
		//#endregion

		//#region styles
		const css = [
			"[data-dsh-next-festival].dsh-nf{--dsh-nf-accent:#c94f45;display:flex;align-items:center;gap:9px;box-sizing:border-box;min-width:132px;max-width:212px;margin:12px 0 10px;padding:5px 11px 5px 8px;border-radius:calc(var(--dsw-radius-md,8px) + 2px);border:1px solid color-mix(in oklab,var(--dsw-alias-label-primary,#111) 12%,transparent);background:color-mix(in oklab,var(--dsw-alias-bg-layer-1,#fff) 78%,transparent);box-shadow:0 2px 14px color-mix(in oklab,var(--dsw-alias-label-primary,#111) 14%,transparent);-webkit-backdrop-filter:blur(16px) saturate(1.25);backdrop-filter:blur(16px) saturate(1.25);color:var(--dsw-alias-label-primary,#111);line-height:1.2;font-variant-numeric:tabular-nums;-webkit-user-select:none;user-select:none}",
			".dsh-nf-ink{flex:none;width:3px;height:26px;border-radius:99px;background:var(--dsh-nf-accent);box-shadow:0 0 9px color-mix(in oklab,var(--dsh-nf-accent) 55%,transparent)}",
			".dsh-nf-body{display:flex;flex-direction:column;gap:3px;min-width:0}",
			".dsh-nf-top{display:flex;align-items:baseline;gap:10px;justify-content:space-between}",
			".dsh-nf-name{font-size:15px;font-weight:650;letter-spacing:.04em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary,#111)}",
			".dsh-nf-date{font-size:10px;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#8a8a92)}",
			".dsh-nf-next{display:flex;align-items:baseline;gap:4px;font-size:11px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#6b6b73)}",
			".dsh-nf-days{font-weight:700;color:var(--dsh-nf-accent)}",
			".dsh-nf-today{font-weight:600;color:var(--dsh-nf-accent)}",
			".dsh-nf-next-name{font-weight:600;letter-spacing:.04em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:104px;color:var(--dsw-alias-label-primary,#111)}",
			".dsh-nf-tip{position:fixed;z-index:2147483000;min-width:212px;max-width:330px;max-height:70vh;overflow:auto;padding:10px 12px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 8px 28px color-mix(in oklab,var(--dsw-alias-label-primary,#111) 18%,transparent);font-size:12px;line-height:18px;pointer-events:none}",
			".dsh-nf-tip-line{font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}",
			".dsh-nf-tip-line[data-indent=true]{padding-left:10px;color:var(--dsw-alias-label-secondary)}",
			"[data-dsh-next-festival].dsh-nf:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4c6ef5));outline-offset:2px}",
			"[data-dsh-next-festival].dsh-nf-row{display:flex;flex-direction:column;gap:12px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}",
			".dsh-nf-head{display:flex;justify-content:space-between;align-items:baseline;gap:24px}",
			".dsh-nf-text{min-width:0}",
			".dsh-nf-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary)}",
			".dsh-nf-desc{margin-top:4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".dsh-nf-value{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}",
			".dsh-nf-groups{display:flex;flex-direction:column;gap:10px}",
			".dsh-nf-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".dsh-nf-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}",
			".dsh-nf-chip{display:inline-flex;align-items:center;padding:5px 11px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:20px;cursor:pointer;transition:border-color 120ms ease,background 120ms ease}",
			".dsh-nf-chip:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsh-nf-chip:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4c6ef5));outline-offset:2px}",
			".dsh-nf-chip[data-active=true]{border-color:var(--dsw-alias-brand-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary)}",
			".dsh-nf-preview{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
			".dsh-nf-preview b{font-weight:650;color:var(--dsw-alias-label-primary)}",
			".dsh-nf-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap}",
			".dsh-nf-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
			".dsh-nf-note[data-notice=unsaved]{color:var(--dsw-alias-state-warn-label,#ffb86c)}",
			".dsh-nf-save{display:inline-flex;align-items:center;justify-content:center;padding:5px 14px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:20px;cursor:pointer;transition:background 120ms ease}",
			".dsh-nf-save:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsh-nf-save:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4c6ef5));outline-offset:2px}",
			".dsh-nf-save[data-active=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}",
			".dsh-nf-save:disabled{opacity:.5;cursor:default}",
			"@media (max-width:900px){.dsh-nf{min-width:0;max-width:172px}.dsh-nf-name{font-size:13px}.dsh-nf-date{font-size:9px}.dsh-nf-next{font-size:10px}}"
		].join("\n");

		/** Install the stylesheet once and hand back its removal. */
		function mountStyles() {
			if (typeof document === "undefined") return function () {};
			if (document.querySelector("style[data-plugin-css=" + JSON.stringify(STYLE_ID) + "]") !== null) return function () {};
			const tag = document.createElement("style");
			tag.dataset.plugin = PLUGIN_ID;
			tag.dataset.pluginCss = STYLE_ID;
			tag.textContent = css;
			document.head.appendChild(tag);
			return function () { tag.remove(); };
		}
		//#endregion

		//#region components
				/** Build the header badge: next festival / solar term plus the current solar-term window. */
		function createBadge(ctx) {
			return function FestivalBadge() {
				const [now, setNow] = React.useState(function () { return Date.now(); });
				const [tipRect, setTipRect] = React.useState(null);
				const openTip = function (e) {
					const rect = e.currentTarget.getBoundingClientRect();
					const vw = window.innerWidth || 1024;
					const width = Math.min(330, vw - 16);
					setTipRect({ left: Math.max(8, Math.min(rect.left, vw - width - 8)), top: rect.bottom + 8 });
				};
				const closeTip = function () { setTipRect(null); };
				const tipNode = function (lines) {
					return h("div", {
						className: "dsh-nf-tip", key: "tip", role: "tooltip",
						style: { left: tipRect.left, top: tipRect.top }
					}, lines.map(function (line, i) {
						const indent = line.indexOf("  ") === 0;
						return h("div", {
							className: "dsh-nf-tip-line", key: i,
							"data-indent": indent ? "true" : "false"
						}, indent ? line.slice(2) : line);
					}));
				};
				React.useEffect(function () {
					const tick = function () { setNow(Date.now()); };
					const timer = window.setInterval(tick, 30000);
					const onVisible = function () { if (document.visibilityState === "visible") tick(); };
					document.addEventListener("visibilitychange", onVisible);
					return function () {
						window.clearInterval(timer);
						document.removeEventListener("visibilitychange", onVisible);
					};
				}, []);
				const current = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
				const locale = activeLanguage(ctx);
				const copy = copyFor(locale);
				const zh = locale.indexOf("zh") === 0;
				const colon = zh ? "：" : ": ";
				const paren = zh ? ["（", "）"] : [" (", ")"];
				const info = nextFestival(current.regions, now);
				const entry = info.next;
				const term = termWindow(now);
				const termLabel = termName(term.current, locale) + " · " + stamp(term.currentAt, locale);
				const nextTermLabel = termName(term.next, locale) + " · " + stamp(term.nextAt, locale);
				if (entry === null) {
					const lines = [copy.termTitle + colon + termLabel, offsetLabel()];
					return h(React.Fragment, null, [
						h("div", {
							className: "dsh-nf", "data-dsh-next-festival": "badge", key: "badge",
							"data-season": SEASON_NAMES[term.season],
							role: "group", tabIndex: 0,
							onMouseEnter: openTip, onMouseLeave: closeTip,
							onFocus: openTip, onBlur: closeTip,
							style: { "--dsh-nf-accent": SEASON_COLORS[term.season] },
							"aria-label": copy.termTitle + ". " + termLabel
						}, h("span", { className: "dsh-nf-next" }, copy.none)),
						tipRect === null ? null : tipNode(lines)
					]);
				}
				const festival = entry.festival;
				const name = nameFor(festival, locale);
				const accent = festival.kind === "term"
					? (SEASON_COLORS[festival.season] || SEASON_COLORS[0])
					: (KIND_COLORS[festival.kind] || KIND_COLORS.traditional);
				const regionName = zh ? entry.region.name : entry.region.en;
				const selectedNames = info.regions.map(function (r) { return zh ? r.name : r.en; }).join(zh ? "、" : ", ");
				const approxDate = (entry.approx ? copy.approx + " " : "") + shortDate(entry.date, locale);
				const labelOf = function (e) {
					const owner = zh ? e.region.name : e.region.en;
					return nameFor(e.festival, locale) + " " + e.date + paren[0] + owner + paren[1];
				};
				const countdown = info.days === 0
					? h("span", { className: "dsh-nf-today", key: "today" }, copy.today)
					: h(React.Fragment, { key: "days" }, [
						h("span", { key: "in" }, copy.inDays),
						h("span", { className: "dsh-nf-days", key: "count" }, String(info.days)),
						h("span", { key: "unit" }, copy.days)
					]);
				const title = [
					name + " · " + approxDate,
					copy.regionLabel + colon + regionName,
					copy.kind + colon + kindName(festival.kind, locale),
					copy.date + colon + entry.date + (entry.approx ? paren[0] + copy.approx + paren[1] : ""),
					info.days === 0 ? copy.today : copy.inDays + " " + info.days + " " + copy.days,
					copy.localDay + colon + entry.localToday,
					copy.termTitle + colon + termLabel,
					copy.nextTerm + colon + nextTermLabel,
					offsetLabel()
				];
				if (info.regions.length > 1) title.push(copy.selected + colon + selectedNames);
				if (entry.approx) title.push(copy.approxNote);
				if (info.sameDay.length > 1) {
					title.push(copy.sameDay + colon);
					for (const e of info.sameDay) title.push("  " + labelOf(e));
				}
				const later = info.upcoming.slice(1).filter(function (e) { return e.date !== entry.date; });
				if (later.length > 0) {
					title.push(copy.after + colon);
					for (const e of later) title.push("  " + labelOf(e));
				}
				title.push(copy.timezone + colon + entry.region.zone);
				const aria = [
					copy.title, name, approxDate,
					info.days === 0 ? copy.today : copy.inDays + " " + info.days + " " + copy.days,
					copy.regionLabel + " " + regionName,
					copy.kind + " " + kindName(festival.kind, locale),
					copy.localDay + " " + entry.localToday,
					copy.termTitle + " " + termLabel,
					copy.nextTerm + " " + nextTermLabel
				];
				if (info.regions.length > 1) aria.push(copy.selected + " " + selectedNames);
				if (entry.approx) aria.push(copy.approxNote);
				if (info.sameDay.length > 1) aria.push(copy.sameDay + " " + info.sameDay.map(labelOf).join(", "));
				if (later.length > 0) aria.push(copy.after + " " + later.map(labelOf).join(", "));
				return h(React.Fragment, null, [
					h("div", {
						className: "dsh-nf", key: "badge",
						"data-dsh-next-festival": "badge",
						"data-kind": festival.kind,
						"data-approx": entry.approx ? "true" : "false",
						"data-season": SEASON_NAMES[term.season],
						role: "group",
						tabIndex: 0,
						onMouseEnter: openTip, onMouseLeave: closeTip,
						onFocus: openTip, onBlur: closeTip,
						style: { "--dsh-nf-accent": accent },
						"aria-label": aria.join(". ")
					}, [
						h("span", { className: "dsh-nf-ink", key: "ink", "aria-hidden": true }),
						h("div", { className: "dsh-nf-body", key: "body" }, [
							h("div", { className: "dsh-nf-top", key: "top" }, [
								h("span", { className: "dsh-nf-name", key: "name" }, termName(term.current, locale)),
								h("span", { className: "dsh-nf-date", key: "date" }, shortInstant(term.currentAt, locale))
							]),
							h("div", { className: "dsh-nf-next", key: "next" }, [
								h("span", { className: "dsh-nf-next-name", key: "name" }, name),
								countdown
							])
						])
					]),
					tipRect === null ? null : tipNode(title)
				]);
			};
		}

/** Build the multi-region picker and position help shown on this bundle's own Plugins page. */
		function createSettings(ctx) {
			return function FestivalSettings(props) {
				const current = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
				const locale = activeLanguage(ctx);
				const zh = locale.indexOf("zh") === 0;
				const t = translator(props, locale);
				const [draftRegions, setDraftRegions] = React.useState(current.regions.slice());
				const [notice, setNotice] = React.useState(null);
				const dirty = !sameRegions(draftRegions, current.regions);
				const dirtyRef = React.useRef(false);
				dirtyRef.current = dirty;
				const signature = current.regions.join(",");
				const signatureRef = React.useRef(signature);
				const externalRef = React.useRef(current.externalAt);
				React.useEffect(function () {
					if (signatureRef.current !== signature ||
						(externalRef.current !== current.externalAt && !dirtyRef.current)) {
						signatureRef.current = signature;
						if (!dirtyRef.current) setDraftRegions(current.regions.slice());
					}
				}, [signature, current.externalAt]);
				React.useEffect(function () {
					if (externalRef.current !== current.externalAt) {
						externalRef.current = current.externalAt;
						setNotice("external");
					}
				}, [current.externalAt]);
				React.useEffect(function () {
					if (notice === null) return;
					const timer = window.setTimeout(function () { setNotice(null); }, 3500);
					return function () { window.clearTimeout(timer); };
				}, [notice]);

				const previewInfo = nextFestival(draftRegions, Date.now());
				const regionGroups = [
					{ key: "cn", label: t("groupCn"), items: REGIONS.filter(function (r) { return r.group === "cn"; }) },
					{ key: "other", label: t("groupOther"), items: REGIONS.filter(function (r) { return r.group === "other"; }) }
				];
				const children = [
					h("div", { className: "dsh-nf-head", key: "head" }, [
						h("div", { className: "dsh-nf-text", key: "text" }, [
							h("div", { className: "dsh-nf-title", key: "title" }, t("region")),
							h("div", { className: "dsh-nf-desc", key: "desc" }, t("regionDesc"))
						]),
						h("div", { className: "dsh-nf-value", key: "value" }, t("selected") + " " + current.regions.length)
					]),
					h("div", { className: "dsh-nf-groups", key: "groups" }, regionGroups.map(function (group) {
						return h("div", { className: "dsh-nf-group", key: group.key }, [
							h("div", { className: "dsh-nf-label", key: "label" }, group.label),
							h("div", { className: "dsh-nf-chips", key: "chips" }, group.items.map(function (item) {
								const active = draftRegions.indexOf(item.id) !== -1;
								return h("button", {
									key: item.id,
									type: "button",
									className: "dsh-nf-chip",
									"data-active": active ? "true" : "false",
									"aria-pressed": active ? "true" : "false",
									title: item.zone,
									onClick: function () {
										if (!active) setDraftRegions(draftRegions.concat([item.id]));
										else if (draftRegions.length > 1) setDraftRegions(draftRegions.filter(function (id) { return id !== item.id; }));
										else setNotice("atLeastOne");
									}
								}, zh ? item.name : item.en);
							}))
						]);
					})),
				];

				if (previewInfo.next !== null) {
					children.push(h("div", { className: "dsh-nf-preview", key: "preview" },
						t("preview"),
						h("b", { key: "name" }, nameFor(previewInfo.next.festival, locale) + " " + previewInfo.next.date),
						previewInfo.days === 0 ? " · " + t("today") : " · " + t("inDays") + " " + previewInfo.days + " " + t("days")
					));
				}

				const note = dirty
					? t("unsaved")
					: notice === "saved" ? t("savedNote")
					: notice === "external" ? t("externalNote")
					: notice === "atLeastOne" ? t("atLeastOne")
					: current.persistent ? t("storageNote") : t("localOnly");

				children.push(h("div", { className: "dsh-nf-foot", key: "foot" }, [
					h("button", {
						key: "save",
						type: "button",
						className: "dsh-nf-save",
						disabled: !dirty,
						onClick: function () { setRegions(draftRegions); setNotice("saved"); }
					}, t("save")),
					h("span", {
						className: "dsh-nf-note", key: "note",
						"data-notice": dirty ? "unsaved" : (notice || "none"), role: "status"
					}, note)
				]));

				return h("div", { className: "dsh-nf-row", "data-dsh-next-festival": "settings" }, children);
			};
		}
		//#endregion

		//#region plugin
		const inject = ["slots", "locale"];

		/** Install styles, dictionaries and both slot registrations. */
		function apply(ctx) {
			ctx.effect(mountStyles, PLUGIN_ID + ": styles");
			ctx.effect(function () {
				/* The locale service takes string dictionaries; COPY also holds a date-format object. */
				const dictionaries = {};
				for (const lang of Object.keys(COPY)) {
					const strings = {};
					for (const key of Object.keys(COPY[lang])) {
						if (typeof COPY[lang][key] === "string") strings[key] = COPY[lang][key];
					}
					dictionaries[lang] = strings;
				}
				return ctx.locale.register(NS, dictionaries);
			}, PLUGIN_ID + ": locale");
			ctx.effect(function () {
				const onStorage = function (event) {
					if (event.key === REGIONS_KEY || event.key === LEGACY_KEY || event.key === null) reloadPreference();
				};
				window.addEventListener("storage", onStorage);
				return function () { window.removeEventListener("storage", onStorage); };
			}, PLUGIN_ID + ": cross-tab preference");

			const Badge = createBadge(ctx);
			ctx.effect(function () {
				try {
					return ctx.slots.inject(HEADER_SLOT, function () {
						return ctx.slots.register({
							name: HEADER_SLOT,
							id: "next-festival",
							order: 0
						}, Badge);
					});
				} catch (error) {
					console.warn(PLUGIN_ID + ": header badge registration failed", error);
					return function () {};
				}
			}, PLUGIN_ID + ": header badge");

			const Settings = createSettings(ctx);
			ctx.effect(function () {
				try {
					return ctx.slots.inject(CONFIG_SLOT, function () {
						return ctx.slots.register({
							name: CONFIG_SLOT,
							key: PLUGIN_ID,
							locale: NS
						}, Settings);
					});
				} catch (error) {
					console.warn(PLUGIN_ID + ": plugin-page region picker registration failed", error);
					return function () {};
				}
			}, PLUGIN_ID + ": plugin-page region picker");
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		/* Pure calendar helpers, exported so an offline Node check can verify dates. */
		exports.calendar = {
			REGIONS: REGIONS,
			FESTIVALS: FESTIVALS,
			TABLE_DATES: TABLE_DATES,
			zoneDay: zoneDay,
			easter: easter,
			nthWeekday: nthWeekday,
			TERMS: TERMS,
			TERM_FESTIVALS: TERM_FESTIVALS,
			termDay: termDay,
			termWindow: termWindow,
			buildCalendarMap: buildCalendarMap,
			expandYear: expandYear,
			nextFestival: nextFestival,
			getSnapshot: getSnapshot
		};
		return module.exports;
	}
});
