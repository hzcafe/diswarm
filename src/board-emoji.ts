// Interoperable names from Chat SDK 4.41, cross-checked against Vercel Board's a8311d07 emoji-table.ts.
// Each line lists a canonical name followed by its Unicode spellings and named aliases.
const vocabulary = `100 💯
thumbs_up 👍 +1 thumbsup
thumbs_down 👎 -1 thumbsdown
clap 👏
wave 👋
pray 🙏
muscle 💪
ok_hand 👌
point_up 👆
point_down 👇
point_left 👈
point_right 👉
raised_hands 🙌
shrug 🤷
facepalm 🤦
heart ❤️ ❤
smile 😊 slightly_smiling_face
laugh 😂 😆 laughing satisfied joy
thinking 🤔 thinking_face
sad 😢 cry white_frowning_face
cry 😭 sob
angry 😠
love_eyes 😍 heart_eyes
cool 😎 sunglasses
wink 😉
surprised 😮 open_mouth
worried 😟
confused 😕
neutral 😐 neutral_face
sleeping 😴
sick 🤢 nauseated_face
mind_blown 🤯 exploding_head
relieved 😌
grimace 😬 grimacing
rolling_eyes 🙄
hug 🤗 hugging_face
zany 🤪 zany_face
check ✅ ✔️ white_check_mark heavy_check_mark
x ❌ ✖️ heavy_multiplication_x
question ❓ ?
exclamation ❗
warning ⚠️
stop 🛑 octagonal_sign
info ℹ️ information_source
fire 🔥
star ⭐
sparkles ✨
lightning ⚡ zap
boom 💥
eyes 👀
green_circle 🟢 large_green_circle
yellow_circle 🟡 large_yellow_circle
red_circle 🔴
blue_circle 🔵 large_blue_circle
white_circle ⚪
black_circle ⚫
rocket 🚀
party 🎉 🥳 tada partying_face
confetti 🎊 confetti_ball
balloon 🎈
gift 🎁
trophy 🏆
medal 🥇 first_place_medal
lightbulb 💡 bulb
gear ⚙️
wrench 🔧
hammer 🔨
bug 🐛
link 🔗
lock 🔒
unlock 🔓
key 🔑
pin 📌 pushpin
memo 📝
clipboard 📋
calendar 📅
clock 🕐 clock1
hourglass ⏳
bell 🔔
megaphone 📢 mega
speech_bubble 💬 speech_balloon
email 📧
inbox 📥 inbox_tray
outbox 📤 outbox_tray
package 📦
folder 📁 file_folder
file 📄 page_facing_up
chart_up 📈 chart_with_upwards_trend
chart_down 📉 chart_with_downwards_trend
coffee ☕
pizza 🍕
beer 🍺
arrow_up ⬆️
arrow_down ⬇️
arrow_left ⬅️
arrow_right ➡️
refresh 🔄 arrows_counterclockwise
sun ☀️ sunny
cloud ☁️
rain 🌧️ rain_cloud
snow ❄️ snowflake
rainbow 🌈
rotating_light 🚨
ship 🚢`;
const names = new Map<string,string>();
const glyphs = new Map<string,string>();
for (const line of vocabulary.split('\n')) {
  const [name = '',glyph = '',...rest] = line.split(' ');
  names.set(name,name);
  glyphs.set(name,glyph);
  for (const alias of [glyph,...rest]) {
    const key = alias.replace(/\uFE0F/g,'');
    if (!names.has(key)) names.set(key,name);
  }
}

const unicodeEmoji = new RegExp('^\\p{RGI_Emoji}$','v');

export function reactionName(input:string) {
  const text = input.trim();
  const custom = /^(?:discord:(\d{1,20})|<a?:[\w]+:(\d{1,20})>)$/.exec(text);
  if (custom) return 'discord:'+(custom[1] ?? custom[2]);
  const short = /^:?([a-z0-9_+-]{1,64}):?$/i.exec(text)?.[1]?.toLowerCase();
  if (short) return names.get(short) ?? short;
  const glyph = text.replace(/\uFE0F/g,'');
  const named = names.get(glyph);
  if (named !== undefined) return named;
  if (text.length <= 64 && unicodeEmoji.test(text)) return text;
  throw new Error('Supply one Unicode emoji, short name or Discord custom emoji ID (discord:ID).');
}
export function reactionDisplay(name:string) {
  return glyphs.get(name) ?? name;
}
