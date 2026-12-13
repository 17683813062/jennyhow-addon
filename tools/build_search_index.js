/**
 * 搜索索引生成器
 *
 * 背景：纯静态 Stremio 插件无法响应任意搜索词（/catalog/{type}/{id}/search=xxx.json
 * 是个动态路径）。业界通行的纯静态解法是预生成「关键词 → 条目 id」的索引文件，
 * 客户端取回后在本地做匹配。
 *
 * 本工具为每个分类生成：
 *   catalog/{type}/{cat}_search.json
 *     { "keywords": { "关键词": ["jennyhow_3053", ...] }, "names": { "完整片名": ["id"] } }
 *
 * 索引来源：
 *   - 作品中文名（含年份后缀的变体）
 *   - 作品名中的连续子串（2 字以上，中文按字、英文按词）
 *   - 导演 / 主演姓名
 *   - 地区、类型
 *   - 首字母（拼音首字母，覆盖 "ymq" → "看了又看" 这类输入习惯）
 *
 * 用法：node tools/build_search_index.js
 */

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

/* ---------------- 拼音首字母 ---------------- */
// 常用汉字 → 拼音首字母映射（覆盖影视常见用字；未收录的按原字符处理）
const PINYIN_INITIAL = {
  a: '啊阿吖嗄锕', ai: '哀挨唉埃皑癌蔼矮艾碍爱隘暧嗳',
  an: '安氨庵谙鹌鞍俺按暗岸胺案肮',
  ao: '凹敖熬翱袄傲奥懊澳骜',
  ba: '八巴扒跋把爸罢坝霸坝捌',
  bai: '白百摆败拜稗柏',
  ban: '班般颁斑搬板版办伴扮拌邦帮',
  bang: '帮邦膀绑棒磅傍',
  bao: '包胞薄宝饱保堡报抱暴豹爆',
  bei: '杯悲碑北贝备背倍被辈',
  ben: '奔本笨',
  beng: '崩甭绷',
  bi: '逼鼻比彼笔币必毕闭壁避臂碧蔽',
  bian: '边编鞭扁贬变便遍辨辩',
  biao: '标表彪',
  bie: '别憋',
  bin: '宾彬滨濒',
  bing: '冰兵炳秉病并',
  bo: '波播伯驳泊勃博搏膊薄卜补捕不布步部簿',
  bu: '不布步部簿',
  ca: '擦猜才材财裁采彩菜踩',
  cai: '才材财裁采彩菜踩',
  can: '参餐残蚕惭惨灿',
  cang: '仓苍藏',
  cao: '操曹草',
  ce: '册侧策测',
  cen: '参岑',
  ceng: '曾层',
  cha: '插查察叉',
  chai: '拆柴',
  chan: '产禅缠颤',
  chang: '长常场厂唱畅倡偿肠',
  chao: '超朝潮吵炒',
  che: '车彻扯',
  chen: '陈晨沉臣尘辰衬',
  cheng: '成城程称诚承乘惩澄',
  chi: '吃池驰迟持尺赤翅',
  chong: '充冲虫崇重',
  chou: '抽愁仇丑',
  chu: '出初除处触厨',
  chuan: '川穿传船',
  chuang: '窗床创闯',
  chui: '吹垂',
  chun: '春纯',
  ci: '此次词刺慈磁',
  cong: '从丛聪',
  cu: '粗醋促',
  cui: '催脆翠',
  cun: '村存寸',
  cuo: '错措',
  da: '搭达答打大',
  dai: '呆代带待戴贷袋',
  dan: '单担丹但淡蛋弹',
  dang: '当党挡荡',
  dao: '刀导岛倒到盗道稻',
  de: '得德',
  deng: '灯登等邓凳',
  di: '低敌迪底抵地弟帝递第',
  dian: '点典电店垫',
  diao: '雕吊调掉',
  die: '爹跌叠碟',
  ding: '丁钉顶定订',
  diu: '丢',
  dong: '东冬董动洞冻',
  dou: '都斗抖豆',
  du: '都读度独渡杜肚',
  duan: '短段断锻',
  dui: '对队堆',
  dun: '顿盾',
  duo: '多朵躲夺',
  e: '俄鹅额恶饿',
  en: '恩',
  er: '而儿耳二',
  fa: '发乏法罚',
  fan: '反饭翻凡烦范犯',
  fang: '方房防放访纺',
  fei: '飞非肥匪费废',
  fen: '分粉份芬奋愤',
  feng: '风封峰疯冯奉缝',
  fo: '佛',
  fou: '否',
  fu: '夫服福浮府父付妇附复富腹负赴腐',
  gai: '该改盖概',
  gan: '干感赶敢甘肝',
  gang: '刚钢港岗纲',
  gao: '高告搞稿',
  ge: '哥格个各歌革隔阁割',
  gei: '给',
  gen: '根跟',
  geng: '更耕',
  gong: '工公功共供宫弓攻',
  gou: '沟构够狗购',
  gu: '古谷股骨鼓故顾固孤估',
  gua: '挂瓜刮',
  guai: '怪拐',
  guan: '关观官管贯冠馆惯罐',
  guang: '光广',
  gui: '归贵鬼规柜跪桂',
  gun: '滚棍',
  guo: '国过果锅郭',
  hai: '还孩海害',
  han: '汉含寒喊罕韩汗旱',
  hang: '行航杭',
  hao: '好号毫豪浩',
  he: '和何合河喝呵核盒贺赫',
  hei: '黑嘿',
  hen: '很恨痕',
  heng: '横衡恒',
  hong: '红洪宏轰',
  hou: '后侯厚猴',
  hu: '呼胡湖虎护忽壶糊',
  hua: '花话华画划化',
  huai: '怀坏淮',
  huan: '换还环缓幻患欢',
  huang: '黄皇煌慌晃',
  hui: '会回灰挥辉毁汇惠慧绘',
  hun: '婚混昏',
  huo: '活火或货获祸',
  ji: '机基激及级即急集几己济计记季寄纪既继技际剂寂祭',
  jia: '家加价佳夹架驾假嫁',
  jian: '间见件建健剑简渐检减剪尖箭肩兼监艰奸',
  jiang: '江将讲奖降姜疆浆匠',
  jiao: '叫交教郊较脚角搅轿胶焦',
  jie: '接结街节姐解介戒界借届杰洁截捷劫',
  jin: '金今近进紧尽劲禁津锦',
  jing: '京经惊精静景警竟境镜',
  jiu: '九久就旧救究酒',
  ju: '举句局巨具剧据距聚居拒',
  juan: '卷捐',
  jue: '觉决绝角掘爵',
  jun: '军均君',
  ka: '卡咖',
  kai: '开凯',
  kan: '看刊砍坎',
  kang: '康抗炕',
  kao: '考靠烤',
  ke: '可科克客课刻颗壳咳渴',
  ken: '肯恳',
  kong: '空孔控恐',
  kou: '口扣',
  ku: '苦库哭枯裤',
  kua: '夸垮',
  kuai: '快块筷',
  kuan: '宽',
  kuang: '况框狂旷',
  kui: '亏愧葵',
  kun: '困昆',
  kuo: '阔扩',
  la: '拉喇腊辣',
  lai: '来赖',
  lan: '蓝兰栏懒烂拦',
  lang: '浪郎狼廊',
  lao: '老劳牢捞',
  le: '乐了勒',
  lei: '类泪雷',
  leng: '冷',
  li: '里李理力立历利礼丽励例粒离梨璃隶篱',
  lian: '连脸练莲联怜廉链',
  liang: '两亮量凉粮良梁',
  liao: '料聊辽疗僚寥',
  lie: '列烈裂猎',
  lin: '林临邻淋磷',
  ling: '灵领令零龄铃凌',
  liu: '六流留刘柳溜',
  long: '龙笼隆聋垄',
  lou: '漏楼',
  lu: '路露录陆炉卢鲁芦',
  lv: '绿旅律虑滤',
  luan: '乱鸾',
  lun: '论轮伦',
  luo: '落罗洛骆络',
  ma: '马妈骂麻码',
  mai: '买卖迈麦埋',
  man: '满慢漫蛮曼',
  mang: '忙盲茫',
  mao: '毛猫毛贸帽貌',
  me: '么',
  mei: '没美每妹梅媒煤眉',
  men: '门们闷',
  meng: '梦孟蒙猛盟',
  mi: '米密迷蜜秘',
  mian: '面免棉眠',
  miao: '秒苗描妙庙',
  mie: '灭',
  min: '民敏',
  ming: '名明命鸣铭',
  mo: '莫末摸模墨摩默磨陌',
  mou: '某',
  mu: '母木目幕慕穆',
  na: '那拿哪纳娜',
  nai: '奶耐乃',
  nan: '南男难',
  nao: '闹脑恼',
  ne: '呢',
  nei: '内',
  neng: '能',
  ni: '你尼泥逆倪',
  nian: '年念',
  niang: '娘酿',
  niao: '鸟',
  nie: '捏聂',
  nin: '您',
  ning: '宁凝拧',
  niu: '牛扭纽',
  nong: '农浓弄',
  nu: '努怒奴',
  nv: '女',
  nuan: '暖',
  o: '哦',
  ou: '偶欧',
  pa: '趴爬怕帕',
  pai: '拍派排牌',
  pan: '盘判盼攀叛',
  pang: '旁胖',
  pao: '跑抛炮泡',
  pei: '配培陪赔佩',
  pen: '喷盆',
  peng: '碰朋 Peng 彭捧棚蓬',
  pi: '批皮疲脾匹披',
  pian: '片偏骗',
  piao: '票飘漂',
  pin: '品贫拼频',
  ping: '平评瓶凭苹屏',
  po: '坡破泼婆迫',
  pu: '普铺扑葡朴浦',
  qi: '起其气期奇齐骑棋旗器企七妻漆祈',
  qia: '恰',
  qian: '前钱千浅签迁牵铅谦潜',
  qiang: '强枪抢墙腔强',
  qiao: '桥巧敲乔侨悄',
  qie: '切且窃',
  qin: '亲琴秦勤禽侵',
  qing: '青轻情清请晴庆氢',
  qiong: '穷琼',
  qiu: '求球秋丘',
  qu: '去取区曲趣渠驱屈',
  quan: '全权劝圈泉犬',
  que: '却确缺',
  qun: '群',
  ran: '然染',
  rang: '让嚷',
  rao: '绕饶',
  re: '热惹',
  ren: '人认任仁忍刃',
  reng: '仍',
  ri: '日',
  rong: '容荣融绒',
  rou: '肉柔',
  ru: '如入乳儒',
  ruan: '软',
  rui: '锐瑞',
  run: '润',
  ruo: '若弱',
  sa: '洒撒萨',
  sai: '赛塞',
  san: '三散伞',
  sang: '桑丧',
  sao: '扫骚嫂',
  se: '色',
  sen: '森',
  sha: '沙杀纱傻厦',
  shai: '晒',
  shan: '山善闪扇衫',
  shang: '上商伤赏晌',
  shao: '少绍烧稍勺',
  she: '设社舍蛇射摄',
  shen: '身深神什审申伸沈慎渗',
  sheng: '生声胜省升剩绳圣盛牲甥',
  shi: '是时事十市实使式识石史师诗施食狮试失室适释饰视试屎',
  shou: '手收受首瘦兽授售',
  shu: '书数术树输属熟述殊叔舒鼠淑',
  shua: '刷耍',
  shuai: '帅摔衰',
  shuan: '拴',
  shuang: '双爽',
  shui: '水谁睡税',
  shun: '顺瞬舜',
  shuo: '说硕',
  si: '四死思司丝私似寺撕斯',
  song: '送松宋颂诵',
  sou: '搜',
  su: '素诉速苏俗宿肃塑',
  suan: '算酸',
  sui: '岁虽随碎隋',
  sun: '孙损笋',
  suo: '所锁索',
  ta: '他它她塔踏',
  tai: '太台抬泰态胎',
  tan: '谈探弹摊坛叹碳',
  tang: '堂唐糖汤躺趟',
  tao: '讨套桃逃陶涛淘',
  te: '特',
  teng: '疼腾藤',
  ti: '题体提替梯踢体剃',
  tian: '天田甜添填',
  tiao: '条跳挑',
  tie: '铁贴帖',
  ting: '听停庭挺亭廷',
  tong: '同通痛童铜桶统',
  tou: '头投透偷',
  tu: '土吐兔突图途徒屠',
  tuan: '团',
  tui: '推腿退',
  tun: '吞屯',
  tuo: '脱托拖驼妥',
  wa: '挖娃瓦袜',
  wai: '外歪',
  wan: '完万晚碗弯玩湾',
  wang: '王往网忘望亡',
  wei: '为位未维委威围卫伟违喂唯尾微伪',
  wen: '文问闻温吻稳',
  weng: '翁',
  wo: '我握卧',
  wu: '五无物午屋务舞乌误吴污',
  xi: '西息喜习洗系希戏细吸析稀溪席袭',
  xia: '下夏吓峡霞侠瞎虾',
  xian: '先现线县限显险鲜闲献贤咸仙',
  xiang: '想向相象项香乡详响享巷箱',
  xiao: '小笑消晓孝校效肖萧销',
  xie: '写些谢鞋血协斜携胁械泄蟹屑',
  xin: '心新信欣辛薪芯',
  xing: '行星性形兴姓幸型刑醒',
  xiong: '兄胸熊雄凶',
  xiu: '休修秀袖绣',
  xu: '需许续序须虚徐絮',
  xuan: '选宣悬旋轩',
  xue: '学血雪穴削',
  xun: '寻训讯迅巡询',
  ya: '压呀亚牙雅鸭芽崖',
  yan: '眼演研言严烟岩沿延盐颜燕宴厌雁',
  yang: '样阳养洋羊杨扬',
  yao: '要药摇腰咬耀邀遥谣',
  ye: '也业叶野夜液爷页',
  yi: '一以已意衣医易依议义益艺疑移亿艺异翼宜仪姨遗怡移',
  yin: '因音引银印阴饮隐尹殷',
  ying: '应影英营硬迎映鹰婴盈',
  yo: '哟',
  yong: '用永勇涌拥庸',
  you: '有又右由油游友优幽忧邮尤犹',
  yu: '于与语雨预鱼育遇域欲愈渔娱宇羽愚',
  yuan: '元原远院愿园员圆源缘怨',
  yue: '月越乐岳阅悦跃',
  yun: '云运允孕晕韵',
  za: '杂砸',
  zai: '再在载灾',
  zan: '赞暂咱',
  zang: '脏藏葬',
  zao: '遭早造噪燥澡枣',
  ze: '则责泽择',
  zei: '贼',
  zen: '怎',
  zeng: '增曾赠',
  zha: '扎渣炸眨',
  zhai: '摘宅窄债',
  zhan: '战占站展沾粘',
  zhang: '张章长掌涨丈障帐',
  zhao: '找照兆招朝赵罩',
  zhe: '这着者折哲浙',
  zhen: '真镇针阵珍震振诊枕',
  zheng: '正政争整证征郑',
  zhi: '之只知直指制止支至治值志织职执纸致',
  zhong: '中种重众终钟忠肿',
  zhou: '周州洲舟粥皱轴宙',
  zhu: '主住助注祝朱猪竹逐珠株诸筑',
  zhua: '抓',
  zhuan: '转专砖传赚',
  zhuang: '装状庄壮撞妆',
  zhui: '追坠',
  zhun: '准',
  zhuo: '着桌捉卓',
  zi: '子自字资紫姿仔滋咨',
  zong: '总宗综纵踪',
  zou: '走奏揍',
  zu: '组足族祖阻租',
  zuan: '钻',
  zui: '最嘴醉罪',
  zun: '尊遵',
  zuo: '做作坐左座昨',
};

// 构建 汉字 → 拼音首字母 的反查表
const CHAR_INITIAL = new Map();
for (const [initial, chars] of Object.entries(PINYIN_INITIAL)) {
  for (const ch of chars) {
    if (!CHAR_INITIAL.has(ch)) CHAR_INITIAL.set(ch, initial[0]);
  }
}

/** 取字符串的拼音首字母（中文取字的首字母，英文/数字保留） */
function pinyinInitials(str) {
  let out = '';
  for (const ch of String(str || '')) {
    if (CHAR_INITIAL.has(ch)) out += CHAR_INITIAL.get(ch);
    else if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase();
  }
  return out;
}

/* ---------------- 索引构建 ---------------- */

/** 从作品名中提取可搜索的关键词变体 */
function nameVariants(name) {
  const out = new Set();
  const raw = String(name || '').trim();
  if (!raw) return out;
  out.add(raw);

  // 去掉年份后缀："终极面试2026" → "终极面试"
  const noYear = raw.replace(/\d{4}\s*年?$/, '').trim();
  if (noYear) out.add(noYear);

  // 去掉"国语/粤语/完整版"等后缀词
  const cleaned = noYear.replace(/(国语|粤语|台配|中字|高清|完整版|修复版|未删减)$/g, '').trim();
  if (cleaned) out.add(cleaned);

  // 中文连续子串（长度 >= 2）
  const cjk = raw.match(/[一-龥]+/g) || [];
  for (const seg of cjk) {
    for (let i = 0; i < seg.length; i++) {
      for (let len = 2; len <= seg.length - i; len++) {
        out.add(seg.slice(i, i + len));
      }
    }
  }

  // 英文单词
  const words = raw.match(/[a-zA-Z]{3,}/g) || [];
  for (const w of words) out.add(w.toLowerCase());

  // 拼音首字母
  const pi = pinyinInitials(cleaned || raw);
  if (pi.length >= 2) out.add(pi);

  return out;
}

function addToMap(map, key, id) {
  if (!key) return;
  let arr = map[key];
  if (!arr) { arr = []; map[key] = arr; }
  if (!arr.includes(id)) arr.push(id);
}

function main() {
  const manifestPath = path.join(SRC, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error('src/manifest.json 不存在，先运行 scrape.js');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  let totalEntries = 0;
  let totalKeywords = 0;

  for (const cat of manifest.catalogs || []) {
    const catFile = path.join(SRC, `catalog/${cat.type}/${cat.id}.json`);
    if (!fs.existsSync(catFile)) continue;
    const catData = JSON.parse(fs.readFileSync(catFile, 'utf8'));

    const keywords = {};   // 关键词 → [id]
    const names = {};      // 完整片名 → [id]
    const ids = [];

    for (const meta of catData.metas || []) {
      const id = meta.id;
      ids.push(id);

      // 完整名（含年份变体）
      addToMap(names, meta.name, id);
      const noYear = String(meta.name || '').replace(/\d{4}\s*年?$/, '').trim();
      if (noYear) addToMap(names, noYear, id);

      // 名称变体 → 关键词
      for (const v of nameVariants(meta.name)) {
        addToMap(keywords, v, id);
      }
      // 拼音首字母
      const pi = pinyinInitials(meta.name);
      if (pi.length >= 2) addToMap(keywords, pi, id);

      // meta 文件里的导演/主演/地区/类型
      const metaFile = path.join(SRC, `meta/${cat.type}/${id}.json`);
      if (fs.existsSync(metaFile)) {
        const m = JSON.parse(fs.readFileSync(metaFile, 'utf8')).meta || {};
        const people = [];
        for (const c of m.credits || []) {
          for (const nm of String(c.name || '').split(/[,，、\/]/)) {
            const t = nm.trim();
            if (t) people.push(t);
          }
        }
        for (const p of people) {
          addToMap(keywords, p, id);
          const ppi = pinyinInitials(p);
          if (ppi.length >= 2) addToMap(keywords, ppi, id);
        }
        if (m.country) addToMap(keywords, m.country, id);
        for (const g of m.genres || []) addToMap(keywords, g, id);
      }
    }

    const outFile = path.join(SRC, `catalog/${cat.type}/${cat.id}_search.json`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({
      catalogId: cat.id,
      type: cat.type,
      count: ids.length,
      ids,
      names,
      keywords,
    }, null, 2), 'utf8');

    totalEntries += ids.length;
    totalKeywords += Object.keys(keywords).length;
    console.log(`  ✓ ${cat.type}/${cat.id}: ${ids.length} 部, ${Object.keys(keywords).length} 个关键词 → ${cat.id}_search.json`);
  }

  console.log(`\n完成：${totalEntries} 部作品, ${totalKeywords} 个搜索关键词`);
}

main();
