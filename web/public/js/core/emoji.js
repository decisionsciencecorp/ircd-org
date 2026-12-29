// Emoji: a built-in Unicode set with shortcodes, search, recently used
// (localStorage, emoji values only), `:shortcode:` autocomplete helpers, and
// a registry of the sidecar's custom emoji whose images are fetched with the
// bearer token into blob: URLs (revoked on sign-out, like file blobs).
//
// Pure where possible so it runs under node:test; the registry takes its
// api, URL functions, and clock by injection.

import { createBlobCache } from './files.js';

/** Custom emoji names, as the sidecar accepts them. */
export const CUSTOM_NAME_RE = /^[a-z0-9_-]{2,32}$/;
/** Sidecar limit on one reaction value, in bytes. */
export const MAX_REACTION_BYTES = 32;
/** localStorage key for recently used emoji (values only; no credentials). */
export const RECENT_KEY = 'ircd-chat.emoji-recent';
export const RECENT_MAX = 24;

export const CATEGORIES = Object.freeze([
  { id: 'smileys', label: 'Smileys', icon: '😀' },
  { id: 'people', label: 'People', icon: '👋' },
  { id: 'nature', label: 'Nature', icon: '🐶' },
  { id: 'food', label: 'Food', icon: '🍕' },
  { id: 'activity', label: 'Activity', icon: '⚽' },
  { id: 'travel', label: 'Travel', icon: '🚀' },
  { id: 'objects', label: 'Objects', icon: '💡' },
  { id: 'symbols', label: 'Symbols', icon: '❤️' },
  { id: 'flags', label: 'Flags', icon: '🏁' },
]);

// "char|shortcode,alias|keywords"
const DATA = {
  smileys: [
    '😀|grinning|happy smile', '😃|smiley|happy joy', '😄|smile|happy joy laugh', '😁|grin|happy teeth',
    '😆|laughing,satisfied|happy laugh', '😅|sweat_smile|relief nervous', '🤣|rofl|laugh floor',
    '😂|joy|laugh tears lol', '🙂|slightly_smiling_face|smile', '🙃|upside_down_face|silly sarcasm',
    '😉|wink|flirt', '😊|blush|happy shy', '😇|innocent|angel halo', '🥰|smiling_face_with_hearts|love crush',
    '😍|heart_eyes|love crush', '🤩|star_struck|wow amazed', '😘|kissing_heart|kiss love', '😗|kissing|kiss',
    '😚|kissing_closed_eyes|kiss', '😋|yum|tasty delicious', '😛|stuck_out_tongue|tongue playful',
    '😜|stuck_out_tongue_winking_eye|crazy playful', '🤪|zany_face|crazy goofy', '😝|stuck_out_tongue_closed_eyes|playful',
    '🤑|money_mouth_face|rich money', '🤗|hugs,hugging|hug', '🤭|hand_over_mouth|oops giggle',
    '🤫|shushing_face|quiet secret', '🤔|thinking|hmm think', '🤐|zipper_mouth_face|secret quiet',
    '🤨|raised_eyebrow|skeptical suspicious', '😐|neutral_face|meh', '😑|expressionless|blank',
    '😶|no_mouth|silent', '😏|smirk|smug', '😒|unamused|meh annoyed', '🙄|roll_eyes|eyeroll whatever',
    '😬|grimacing|awkward', '😌|relieved|calm', '😔|pensive|sad', '😪|sleepy|tired', '🤤|drooling_face|drool',
    '😴|sleeping|zzz tired', '😷|mask|sick ill', '🤒|face_with_thermometer|sick ill', '🤕|face_with_head_bandage|hurt',
    '🤢|nauseated_face|sick gross', '🤮|vomiting_face|sick gross', '🤧|sneezing_face|sick cold', '🥵|hot_face|heat',
    '🥶|cold_face|freezing', '🥴|woozy_face|dizzy drunk', '😵|dizzy_face|dizzy', '🤯|exploding_head|mind blown',
    '🤠|cowboy_hat_face|cowboy', '🥳|partying_face|party celebrate', '😎|sunglasses|cool', '🤓|nerd_face|nerd geek',
    '🧐|monocle_face|inspect', '😕|confused|unsure', '😟|worried|nervous', '🙁|slightly_frowning_face|sad',
    '😮|open_mouth|surprised wow', '😯|hushed|surprised', '😲|astonished|shocked', '😳|flushed|embarrassed',
    '🥺|pleading_face|puppy eyes please', '😦|frowning|sad', '😧|anguished|pain', '😨|fearful|scared',
    '😰|cold_sweat|nervous', '😥|disappointed_relieved|phew', '😢|cry|sad tear', '😭|sob|cry sad',
    '😱|scream|scared horror', '😖|confounded|frustrated', '😣|persevere|struggle', '😞|disappointed|sad',
    '😓|sweat|hard work', '😩|weary|tired', '😫|tired_face|exhausted', '🥱|yawning_face|bored tired',
    '😤|triumph|proud huff', '😡|rage|angry mad', '😠|angry|mad', '🤬|cursing_face|swear angry',
    '😈|smiling_imp|devil evil', '👿|imp|devil angry', '💀|skull|dead dying', '☠️|skull_and_crossbones|danger death',
    '💩|poop,hankey|crap', '🤡|clown_face|clown', '👻|ghost|halloween boo', '👽|alien|ufo', '🤖|robot|bot',
    '😺|smiley_cat|cat happy', '😹|joy_cat|cat laugh', '😻|heart_eyes_cat|cat love', '🙈|see_no_evil|monkey shy',
    '🙉|hear_no_evil|monkey', '🙊|speak_no_evil|monkey oops',
  ],
  people: [
    '👋|wave|hello hi bye', '🤚|raised_back_of_hand|hand', '✋|hand,raised_hand|stop high five', '🖖|vulcan_salute|spock',
    '👌|ok_hand|okay perfect', '🤌|pinched_fingers|italian', '✌️|v|peace victory', '🤞|crossed_fingers|luck hope',
    '🤟|love_you_gesture|ily', '🤘|metal|rock horns', '🤙|call_me_hand|shaka', '👈|point_left|left',
    '👉|point_right|right', '👆|point_up_2|up', '👇|point_down|down', '☝️|point_up|up one',
    '👍|+1,thumbsup|yes like approve agree', '👎|-1,thumbsdown|no dislike disagree', '✊|fist_raised|power',
    '👊|fist_oncoming,punch|bump', '🤛|fist_left|bump', '🤜|fist_right|bump', '👏|clap|applause bravo',
    '🙌|raised_hands|hooray celebrate', '👐|open_hands|hug', '🤲|palms_up_together|prayer', '🤝|handshake|deal agree',
    '🙏|pray|please thanks hope', '✍️|writing_hand|write', '💅|nail_care|nails', '💪|muscle|strong flex',
    '🧠|brain|smart think', '👀|eyes|look see watching', '👁️|eye|look', '👅|tongue|taste', '👄|lips|mouth',
    '👶|baby|child', '🧒|child|kid', '👦|boy|kid', '👧|girl|kid', '🧑|adult|person', '👨|man|person',
    '👩|woman|person', '🧓|older_adult|elder', '👴|older_man|elder', '👵|older_woman|elder',
    '🙋|raising_hand|question me', '🙇|bow|sorry thanks', '🤦|facepalm|ugh', '🤷|shrug|dunno whatever',
    '🙆|ok_person|ok', '🙅|no_good|no stop', '💁|tipping_hand_person|info sass', '🧑‍💻|technologist|coder developer',
    '👩‍💻|woman_technologist|coder developer', '👨‍💻|man_technologist|coder developer', '🧑‍🚀|astronaut|space',
    '🥷|ninja|stealth', '🦸|superhero|hero', '🧙|mage|wizard magic', '🧛|vampire|halloween', '🧟|zombie|undead',
    '🕺|man_dancing|dance disco', '💃|dancer|dance', '🏃|runner,running|run fast', '🚶|walking|walk',
    '👯|dancers|party bunny', '🧘|lotus_position|yoga calm', '👪|family|parents', '🗣️|speaking_head|talk speak',
    '👤|bust_in_silhouette|user', '👥|busts_in_silhouette|users group',
  ],
  nature: [
    '🐶|dog|puppy pet', '🐱|cat|kitten pet', '🐭|mouse|animal', '🐹|hamster|pet', '🐰|rabbit|bunny',
    '🦊|fox_face,fox|animal', '🐻|bear|animal', '🐼|panda_face,panda|animal', '🐨|koala|animal', '🐯|tiger|cat',
    '🦁|lion|cat king', '🐮|cow|animal', '🐷|pig|animal', '🐸|frog|animal', '🐵|monkey_face|animal',
    '🐔|chicken|bird', '🐧|penguin|bird', '🐦|bird|tweet', '🐤|baby_chick|bird', '🦆|duck|bird',
    '🦅|eagle|bird', '🦉|owl|bird wise', '🦇|bat|halloween', '🐺|wolf|animal', '🐗|boar|animal',
    '🐴|horse|animal', '🦄|unicorn|magic', '🐝|bee,honeybee|insect', '🐛|bug|insect', '🦋|butterfly|insect',
    '🐌|snail|slow', '🐞|lady_beetle,ladybug|insect', '🐜|ant|insect', '🕷️|spider|insect', '🦂|scorpion|animal',
    '🐢|turtle|slow', '🐍|snake|python', '🦎|lizard|reptile', '🦖|t-rex|dinosaur', '🦕|sauropod|dinosaur',
    '🐙|octopus|sea', '🦑|squid|sea', '🦀|crab|rust ferris', '🐡|blowfish|fish', '🐠|tropical_fish|fish',
    '🐟|fish|sea', '🐬|dolphin|sea', '🐳|whale|sea docker', '🦈|shark|sea', '🐊|crocodile|reptile',
    '🐘|elephant|animal php', '🦒|giraffe|animal', '🦘|kangaroo|animal', '🐿️|chipmunk|squirrel',
    '🦔|hedgehog|animal', '🐾|feet,paw_prints|paws', '🐉|dragon|myth', '🌵|cactus|desert plant',
    '🎄|christmas_tree|holiday', '🌲|evergreen_tree|tree', '🌳|deciduous_tree|tree', '🌴|palm_tree|tree beach',
    '🌱|seedling|plant grow', '🌿|herb|plant', '🍀|four_leaf_clover|luck', '🍁|maple_leaf|fall canada',
    '🍂|fallen_leaf|autumn', '🍄|mushroom|fungus', '💐|bouquet|flowers', '🌷|tulip|flower', '🌹|rose|flower love',
    '🌺|hibiscus|flower', '🌸|cherry_blossom|flower spring', '🌼|blossom|flower', '🌻|sunflower|flower',
    '🌞|sun_with_face|sunny', '🌝|full_moon_with_face|moon', '🌚|new_moon_with_face|moon dark',
    '🌙|crescent_moon|night', '⭐|star|favorite', '🌟|star2|glowing', '✨|sparkles|shiny magic new',
    '⚡|zap|lightning fast', '🔥|fire|hot lit flame', '🌈|rainbow|pride', '☀️|sunny|sun weather',
    '⛅|partly_sunny|weather cloud', '☁️|cloud|weather', '🌧️|cloud_with_rain|rain weather',
    '⛈️|cloud_with_lightning_and_rain|storm', '❄️|snowflake|winter cold', '☃️|snowman_with_snow|winter',
    '⛄|snowman|winter', '🌊|ocean|wave sea', '💧|droplet|water', '🌍|earth_africa|globe world',
    '🌎|earth_americas|globe world', '🌏|earth_asia|globe world',
  ],
  food: [
    '🍏|green_apple|fruit', '🍎|apple|fruit', '🍐|pear|fruit', '🍊|tangerine,orange|fruit', '🍋|lemon|fruit sour',
    '🍌|banana|fruit', '🍉|watermelon|fruit', '🍇|grapes|fruit', '🍓|strawberry|fruit', '🫐|blueberries|fruit',
    '🍒|cherries|fruit', '🍑|peach|fruit', '🥭|mango|fruit', '🍍|pineapple|fruit', '🥥|coconut|fruit',
    '🥝|kiwi_fruit|fruit', '🍅|tomato|vegetable', '🍆|eggplant|vegetable', '🥑|avocado|fruit',
    '🥦|broccoli|vegetable', '🥕|carrot|vegetable', '🌽|corn|vegetable', '🌶️|hot_pepper|spicy',
    '🥔|potato|vegetable', '🧄|garlic|vegetable', '🧅|onion|vegetable', '🥐|croissant|bread french',
    '🍞|bread|toast', '🥖|baguette_bread|bread', '🥨|pretzel|snack', '🧀|cheese|food', '🥚|egg|breakfast',
    '🍳|fried_egg|cooking breakfast', '🥞|pancakes|breakfast', '🧇|waffle|breakfast', '🥓|bacon|breakfast',
    '🍗|poultry_leg|chicken', '🍖|meat_on_bone|meat', '🌭|hotdog|food', '🍔|hamburger|burger food',
    '🍟|fries|food', '🍕|pizza|food', '🥪|sandwich|food', '🌮|taco|food mexican', '🌯|burrito|food mexican',
    '🥗|green_salad|salad healthy', '🍝|spaghetti|pasta', '🍜|ramen|noodles', '🍲|stew|food', '🍛|curry|food',
    '🍣|sushi|food japanese', '🍱|bento|food japanese', '🥟|dumpling|food', '🍤|fried_shrimp|tempura',
    '🍚|rice|food', '🍙|rice_ball|onigiri', '🍦|icecream|dessert', '🍩|doughnut|donut dessert',
    '🍪|cookie|dessert', '🎂|birthday|cake party', '🍰|cake|dessert', '🧁|cupcake|dessert',
    '🍫|chocolate_bar|dessert', '🍬|candy|sweet', '🍭|lollipop|sweet', '🍿|popcorn|movie snack',
    '🧂|salt|spice', '☕|coffee|drink morning', '🍵|tea|drink', '🧋|bubble_tea|boba drink', '🥤|cup_with_straw|soda drink',
    '🍺|beer|drink', '🍻|beers|cheers drink', '🥂|clinking_glasses|cheers celebrate', '🍷|wine_glass|drink',
    '🥃|tumbler_glass|whisky drink', '🍸|cocktail|drink', '🍹|tropical_drink|drink', '🍾|champagne|celebrate',
    '🧊|ice_cube|cold', '🥄|spoon|cutlery', '🍴|fork_and_knife|cutlery',
  ],
  activity: [
    '⚽|soccer|football sport', '🏀|basketball|sport', '🏈|football|sport', '⚾|baseball|sport',
    '🎾|tennis|sport', '🏐|volleyball|sport', '🏉|rugby_football|sport', '🎱|8ball|pool billiards',
    '🏓|ping_pong|sport', '🏸|badminton|sport', '🥅|goal_net|sport', '🏒|ice_hockey|sport', '⛳|golf|sport',
    '🏹|bow_and_arrow|archery', '🎣|fishing_pole_and_fish|fishing', '🥊|boxing_glove|sport', '🥋|martial_arts_uniform|karate',
    '⛸️|ice_skate|skating', '🎿|ski|sport', '🛷|sled|winter', '🏂|snowboarder|sport', '🏋️|weight_lifting|gym',
    '🚴|bicyclist|bike', '🏆|trophy|win award', '🥇|1st_place_medal|gold first win', '🥈|2nd_place_medal|silver',
    '🥉|3rd_place_medal|bronze', '🏅|medal_sports|award', '🎖️|medal_military|award', '🎗️|reminder_ribbon|ribbon',
    '🎫|ticket|event', '🎪|circus_tent|circus', '🎭|performing_arts|theater', '🎨|art|paint palette',
    '🎬|clapper|movie film', '🎤|microphone|sing karaoke', '🎧|headphones|music', '🎼|musical_score|music',
    '🎹|musical_keyboard|piano', '🥁|drum|music', '🎷|saxophone|music', '🎺|trumpet|music', '🎸|guitar|music rock',
    '🎻|violin|music', '🎲|game_die|dice random', '♟️|chess_pawn|chess', '🎯|dart|target bullseye goal',
    '🎳|bowling|sport', '🎮|video_game|gaming controller', '🕹️|joystick|gaming', '🧩|jigsaw|puzzle',
    '🎉|tada|party celebrate hooray', '🎊|confetti_ball|party celebrate', '🎈|balloon|party birthday',
    '🎁|gift|present birthday', '🎀|ribbon|gift', '🎃|jack_o_lantern|halloween pumpkin', '🎆|fireworks|celebrate',
    '🎇|sparkler|celebrate', '🧨|firecracker|boom', '🪄|magic_wand|magic',
  ],
  travel: [
    '🚗|car,red_car|drive', '🚕|taxi|car', '🚙|blue_car|suv', '🚌|bus|transit', '🚎|trolleybus|transit',
    '🏎️|racing_car|fast', '🚓|police_car|cop', '🚑|ambulance|emergency', '🚒|fire_engine|emergency',
    '🚚|truck|delivery', '🚜|tractor|farm', '🛴|kick_scooter|scooter', '🚲|bike|bicycle', '🛵|motor_scooter|scooter',
    '🏍️|motorcycle|bike', '🚨|rotating_light|alert siren emergency', '🚥|traffic_light|signal', '🚧|construction|wip work',
    '⚓|anchor|ship', '⛵|sailboat|boat', '🚤|speedboat|boat', '🚢|ship|boat', '✈️|airplane|plane flight travel',
    '🛫|flight_departure|plane', '🛬|flight_arrival|plane', '🚁|helicopter|fly', '🚀|rocket|launch ship deploy fast',
    '🛸|flying_saucer|ufo', '🛰️|artificial_satellite|space', '🚂|steam_locomotive|train', '🚆|train2|train',
    '🚇|metro|subway', '🗺️|world_map|map', '🧭|compass|navigate', '🏔️|mountain_snow|mountain', '⛰️|mountain|hike',
    '🌋|volcano|eruption', '🏕️|camping|tent', '🏖️|beach_umbrella|beach vacation', '🏝️|desert_island|island vacation',
    '🏠|house|home', '🏡|house_with_garden|home', '🏢|office|work building', '🏥|hospital|health',
    '🏦|bank|money', '🏨|hotel|travel', '🏫|school|education', '🏭|factory|industry', '🏰|european_castle|castle',
    '🗼|tokyo_tower|tower', '🗽|statue_of_liberty|nyc', '⛪|church|building', '🌁|foggy|fog', '🌃|night_with_stars|night city',
    '🌅|sunrise|morning', '🌇|city_sunset|evening', '🌉|bridge_at_night|bridge', '🎢|roller_coaster|fun',
    '⛽|fuelpump|gas', '🛑|stop_sign|stop halt', '🌐|globe_with_meridians|internet web world',
  ],
  objects: [
    '⌚|watch|time', '📱|iphone,mobile_phone|phone', '💻|computer,laptop|pc', '⌨️|keyboard|type',
    '🖥️|desktop_computer|pc', '🖨️|printer|print', '🖱️|computer_mouse|click', '💾|floppy_disk|save',
    '💿|cd|disc', '📷|camera|photo', '📸|camera_flash|photo', '📹|video_camera|record', '🎥|movie_camera|film',
    '📞|telephone_receiver|call phone', '☎️|phone,telephone|call', '📺|tv|television', '📻|radio|music',
    '🎙️|studio_microphone|podcast', '⏰|alarm_clock|time wake', '⏳|hourglass_flowing_sand|wait time',
    '⌛|hourglass|time wait', '📡|satellite|antenna', '🔋|battery|power', '🔌|electric_plug|power',
    '💡|bulb|idea light', '🔦|flashlight|light', '🕯️|candle|light', '🧯|fire_extinguisher|safety',
    '💸|money_with_wings|spend', '💵|dollar|money', '💰|moneybag|money rich', '💳|credit_card|money pay',
    '💎|gem|diamond jewel', '⚖️|balance_scale|law justice', '🧰|toolbox|tools', '🔧|wrench|fix tool',
    '🔨|hammer|tool build', '⚒️|hammer_and_pick|tools', '🛠️|hammer_and_wrench|tools fix', '⛏️|pick|tool mine',
    '🔩|nut_and_bolt|hardware', '⚙️|gear|settings config', '🧱|bricks|wall build', '⛓️|chains|link',
    '🧲|magnet|attract', '🔫|gun,water_pistol|squirt', '💣|bomb|boom', '🔪|hocho,knife|cut', '🛡️|shield|security protect',
    '🔮|crystal_ball|fortune magic', '🧿|nazar_amulet|luck', '💊|pill|medicine', '💉|syringe|vaccine',
    '🧬|dna|science', '🔬|microscope|science', '🔭|telescope|science space', '🧪|test_tube|science test experiment',
    '🌡️|thermometer|temperature', '🧹|broom|clean', '🧺|basket|laundry', '🧻|roll_of_paper|toilet paper',
    '🚽|toilet|bathroom', '🛁|bathtub|bath', '🔑|key|password lock', '🗝️|old_key|lock', '🚪|door|exit',
    '🛋️|couch_and_lamp|sofa', '🛏️|bed|sleep', '🧸|teddy_bear|toy', '🖼️|framed_picture|art', '🛒|shopping_cart|shop',
    '✉️|email,envelope|mail letter', '📧|e-mail|mail', '📨|incoming_envelope|mail',
    '📦|package|box ship release', '📮|postbox|mail', '📝|memo,pencil|note write', '📄|page_facing_up|document',
    '📃|page_with_curl|document', '📑|bookmark_tabs|document', '📊|bar_chart|stats graph', '📈|chart_with_upwards_trend|up growth',
    '📉|chart_with_downwards_trend|down decline', '🗒️|spiral_notepad|notes', '📆|calendar|date', '📅|date|calendar',
    '🗓️|spiral_calendar|calendar', '📇|card_index|contacts', '📋|clipboard|copy paste', '📌|pushpin|pin',
    '📍|round_pushpin|location pin', '📎|paperclip|attach', '🖇️|paperclips|attach', '📏|straight_ruler|measure',
    '📐|triangular_ruler|measure', '✂️|scissors|cut', '🗃️|card_file_box|archive', '🗄️|file_cabinet|archive',
    '🗑️|wastebasket|trash delete', '🔒|lock|secure private', '🔓|unlock|open', '🔐|closed_lock_with_key|secure',
    '🔏|lock_with_ink_pen|private', '📚|books|library read', '📖|book,open_book|read', '🔖|bookmark|save',
    '🏷️|label|tag', '🔗|link|url chain', '📣|mega|announce loud', '📢|loudspeaker|announce', '🔔|bell|notify',
    '🔕|no_bell|mute quiet', '🎵|musical_note|music', '🎶|notes|music', '🔍|mag|search find', '🔎|mag_right|search find',
    '🪲|beetle|bug debug', '🧾|receipt|bill', '🪙|coin|money', '🪜|ladder|climb',
  ],
  symbols: [
    '❤️|heart|love', '🧡|orange_heart|love', '💛|yellow_heart|love', '💚|green_heart|love', '💙|blue_heart|love',
    '💜|purple_heart|love', '🖤|black_heart|love', '🤍|white_heart|love', '🤎|brown_heart|love',
    '💔|broken_heart|sad', '❣️|heavy_heart_exclamation|love', '💕|two_hearts|love', '💞|revolving_hearts|love',
    '💓|heartbeat|love', '💗|heartpulse|love', '💖|sparkling_heart|love', '💘|cupid|love', '💝|gift_heart|love',
    '💯|100|hundred perfect score', '💢|anger|angry', '💥|boom,collision|explode', '💫|dizzy|star',
    '💦|sweat_drops|water', '💨|dash|fast wind', '💬|speech_balloon|comment chat', '💭|thought_balloon|think',
    '🗯️|right_anger_bubble|angry', '💤|zzz|sleep', '✅|white_check_mark|done check yes complete',
    '☑️|ballot_box_with_check|done check', '✔️|heavy_check_mark|done check', '❌|x|no wrong cross cancel',
    '❎|negative_squared_cross_mark|no', '➕|heavy_plus_sign|plus add', '➖|heavy_minus_sign|minus',
    '➗|heavy_division_sign|divide', '✖️|heavy_multiplication_x|times', '❓|question|what huh',
    '❔|grey_question|what', '❗|exclamation,heavy_exclamation_mark|important bang', '❕|grey_exclamation|bang',
    '‼️|bangbang|important', '⁉️|interrobang|what', '⚠️|warning|caution alert', '🚫|no_entry_sign|forbidden ban',
    '⛔|no_entry|stop forbidden', '♻️|recycle|green', '🔰|beginner|new', '⭕|o|circle', '🆗|ok|okay',
    '🆕|new|fresh', '🆒|cool|nice', '🆓|free|gratis', '🆙|up|level', '🆘|sos|help emergency', '🔝|top|best',
    '🔜|soon|later', '🔙|back|return', '🔛|on|enabled', '🔚|end|finish', '▶️|arrow_forward|play',
    '⏸️|pause_button|pause', '⏹️|stop_button|stop', '⏺️|record_button|record', '⏩|fast_forward|skip',
    '⏪|rewind|back', '🔁|repeat|loop', '🔄|arrows_counterclockwise|refresh sync reload', '🔃|arrows_clockwise|refresh',
    '⬆️|arrow_up|up', '⬇️|arrow_down|down', '⬅️|arrow_left|left', '➡️|arrow_right|right',
    '↩️|leftwards_arrow_with_hook|undo reply', '↪️|arrow_right_hook|redo', '🔀|twisted_rightwards_arrows|shuffle merge',
    'ℹ️|information_source|info', '🔤|abc|letters', '🔢|1234|numbers', '#️⃣|hash|number pound', '*️⃣|asterisk|star',
    '0️⃣|zero|number', '1️⃣|one|number', '2️⃣|two|number', '3️⃣|three|number', '🔟|keycap_ten|number ten',
    '🔴|red_circle|red dot', '🟠|orange_circle|orange', '🟡|yellow_circle|yellow', '🟢|green_circle|green online',
    '🔵|large_blue_circle,blue_circle|blue', '🟣|purple_circle|purple', '⚫|black_circle|black', '⚪|white_circle|white',
    '🟥|red_square|red', '🟩|green_square|green', '🟦|blue_square|blue', '⬛|black_large_square|black',
    '⬜|white_large_square|white', '🔶|large_orange_diamond|diamond', '🔷|large_blue_diamond|diamond',
    '🔺|small_red_triangle|up', '🔻|small_red_triangle_down|down', '♠️|spades|cards', '♥️|hearts|cards',
    '♦️|diamonds|cards', '♣️|clubs|cards', '🃏|black_joker|cards', '™️|tm|trademark', '©️|copyright|c',
    '®️|registered|r', '〰️|wavy_dash|wave', '➰|curly_loop|loop', '✳️|eight_spoked_asterisk|star',
    '❇️|sparkle|star', '🔆|high_brightness|bright', '🔅|low_brightness|dim', '🏧|atm|money',
    '♿|wheelchair|accessible', '🚾|wc|toilet', '🛂|passport_control|passport', '🔞|underage|18',
    '📵|no_mobile_phones|phone', '🔇|mute|silent', '🔈|speaker|sound', '🔊|loud_sound|volume', '🕐|clock1|time',
    '☮️|peace_symbol|peace', '☯️|yin_yang|balance', '♾️|infinity|forever', '⚛️|atom_symbol|science react',
    '🏳️‍🌈|rainbow_flag|pride lgbt', '🏳️‍⚧️|transgender_flag|pride trans',
  ],
  flags: [
    '🏁|checkered_flag|finish race', '🚩|triangular_flag_on_post|red flag', '🎌|crossed_flags|japan',
    '🏴|black_flag|flag', '🏳️|white_flag|surrender', '🏴‍☠️|pirate_flag|pirate', '🇺🇳|united_nations|un',
    '🇪🇺|eu,european_union|europe', '🇺🇸|us|usa america', '🇨🇦|canada|ca', '🇲🇽|mexico|mx', '🇧🇷|brazil|br',
    '🇦🇷|argentina|ar', '🇬🇧|gb,uk|britain england', '🇮🇪|ireland|ie', '🇫🇷|fr|france', '🇩🇪|de|germany',
    '🇪🇸|es|spain', '🇮🇹|it|italy', '🇵🇹|portugal|pt', '🇳🇱|netherlands|nl dutch', '🇧🇪|belgium|be',
    '🇨🇭|switzerland|ch', '🇦🇹|austria|at', '🇸🇪|sweden|se', '🇳🇴|norway|no', '🇩🇰|denmark|dk',
    '🇫🇮|finland|fi', '🇵🇱|poland|pl', '🇺🇦|ukraine|ua', '🇬🇷|greece|gr', '🇹🇷|tr|turkey', '🇮🇱|israel|il',
    '🇮🇳|india|in', '🇨🇳|cn|china', '🇯🇵|jp|japan', '🇰🇷|kr|korea', '🇹🇼|taiwan|tw', '🇸🇬|singapore|sg',
    '🇦🇺|australia|au', '🇳🇿|new_zealand|nz', '🇿🇦|south_africa|za', '🇳🇬|nigeria|ng', '🇰🇪|kenya|ke',
    '🇪🇬|egypt|eg',
  ],
};

function build() {
  const out = [];
  for (const cat of CATEGORIES) {
    for (const row of DATA[cat.id]) {
      const [char, codes, keywords = ''] = row.split('|');
      const list = codes.split(',');
      out.push(
        Object.freeze({
          type: 'unicode',
          char,
          code: list[0],
          codes: Object.freeze(list),
          name: list[0].replace(/_/g, ' '),
          keywords: Object.freeze(keywords.split(' ').filter(Boolean)),
          cat: cat.id,
        }),
      );
    }
  }
  return Object.freeze(out);
}

/** Every built-in emoji: {type:'unicode', char, code, codes, name, keywords, cat}. */
export const UNICODE_EMOJI = build();

const BY_CHAR = new Map(UNICODE_EMOJI.map((e) => [e.char, e]));
const BY_CODE = new Map();
for (const e of UNICODE_EMOJI) for (const c of e.codes) if (!BY_CODE.has(c)) BY_CODE.set(c, e);

/** The built-in emoji for a character, or null. */
export const emojiByChar = (char) => BY_CHAR.get(char) || null;
/** The built-in emoji for a shortcode (no colons), or null. */
export const emojiByCode = (code) => BY_CODE.get(String(code).toLowerCase()) || null;
/** Built-in emoji in one category, in order. */
export const emojiInCategory = (cat) => UNICODE_EMOJI.filter((e) => e.cat === cat);

/** UTF-8 length of a string. */
export function byteLength(s) {
  return new TextEncoder().encode(String(s)).length;
}

/** A custom emoji item for the picker and autocomplete. */
export function customItem(name) {
  return { type: 'custom', name, code: name, value: `:${name}:` };
}

/** The text an item inserts (a character, or `:name:` for custom). */
export function itemValue(item) {
  return item.type === 'custom' ? `:${item.name}:` : item.char;
}

/** Whether `item` can be used as a reaction (fits the reaction byte cap). */
export function reactable(item) {
  return byteLength(itemValue(item)) <= MAX_REACTION_BYTES;
}

function normalizeQuery(q) {
  return String(q || '')
    .trim()
    .toLowerCase()
    .replace(/^:+|:+$/g, '');
}

function scoreCodes(codes, keywords, q) {
  let best = Infinity;
  for (const c of codes) {
    if (c === q) return 0;
    if (c.startsWith(q)) best = Math.min(best, 1);
    else if (c.split(/[_-]/).some((w) => w.startsWith(q))) best = Math.min(best, 2);
    else if (c.includes(q)) best = Math.min(best, 4);
  }
  if (best > 3 && keywords.some((k) => k.startsWith(q))) best = 3;
  return best;
}

/**
 * Search built-in and custom emoji by name, shortcode, or keyword.
 * `custom` is a list of names. Results are items (`unicode` or `custom`),
 * best matches first: exact, prefix, word prefix, keyword, substring.
 */
export function searchEmoji(query, { custom = [], limit = 64 } = {}) {
  const q = normalizeQuery(query);
  if (!q) return [];
  const scored = [];
  let i = 0;
  for (const name of custom) {
    const s = scoreCodes([name], [], q);
    if (s < Infinity) scored.push({ s, i: i++, item: customItem(name) });
  }
  for (const e of UNICODE_EMOJI) {
    const s = scoreCodes(e.codes, e.keywords, q);
    if (s < Infinity) scored.push({ s, i: i++, item: e });
  }
  scored.sort((a, b) => a.s - b.s || a.i - b.i);
  return scored.slice(0, limit).map((x) => x.item);
}

/** Item for a stored recent value, or null when it is unknown or gone. */
export function itemForValue(value, customNames = []) {
  const v = String(value || '');
  const m = /^:([a-z0-9_-]{2,32}):$/.exec(v);
  if (m) return customNames.includes(m[1]) ? customItem(m[1]) : null;
  return emojiByChar(v);
}

/**
 * The items a picker shows: search results while there is a query, else the
 * chosen tab ('recent', 'custom', or a category id).
 */
export function pickerItems({ query = '', tab = 'recent', recent = [], custom = [], limit = 200 } = {}) {
  if (normalizeQuery(query)) return searchEmoji(query, { custom, limit });
  if (tab === 'recent') return recent.map((v) => itemForValue(v, custom)).filter(Boolean);
  if (tab === 'custom') return custom.map(customItem);
  return emojiInCategory(tab);
}

/**
 * Next index in a grid of `count` cells, `cols` wide, for a navigation key.
 * Returns the same index for keys it does not handle.
 */
export function moveIndex(index, key, count, cols) {
  if (count <= 0) return -1;
  const i = Math.max(0, Math.min(index, count - 1));
  switch (key) {
    case 'ArrowRight':
      return Math.min(i + 1, count - 1);
    case 'ArrowLeft':
      return Math.max(i - 1, 0);
    case 'ArrowDown':
      return i + cols < count ? i + cols : i;
    case 'ArrowUp':
      return i - cols >= 0 ? i - cols : i;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    case 'PageDown':
      return Math.min(i + cols * 4, count - 1);
    case 'PageUp':
      return Math.max(i - cols * 4, 0);
    default:
      return i;
  }
}

function validRecent(v) {
  return typeof v === 'string' && (BY_CHAR.has(v) || /^:[a-z0-9_-]{2,32}:$/.test(v));
}

/**
 * Recently used emoji in `storage` (localStorage or null). Only emoji
 * values are stored: characters and `:custom:` names.
 */
export function createRecents({ storage = null, key = RECENT_KEY, max = RECENT_MAX } = {}) {
  let list = [];
  try {
    const raw = storage ? storage.getItem(key) : null;
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = [...new Set(parsed.filter(validRecent))].slice(0, max);
  } catch {
    list = [];
  }
  function save() {
    try {
      storage?.setItem(key, JSON.stringify(list));
    } catch {
      // storage full or blocked: recents stay in memory
    }
  }
  return {
    list: () => list.slice(),
    /** Move `value` to the front. Unknown values are ignored. */
    add(value) {
      if (!validRecent(value)) return false;
      list = [value, ...list.filter((v) => v !== value)].slice(0, max);
      save();
      return true;
    },
    clear() {
      list = [];
      try {
        storage?.removeItem(key);
      } catch {
        // ignore
      }
    },
  };
}

// ---------------------------------------------------------------- composer shortcodes

/**
 * The `:query` being typed at `caret`, or null. Starts after whitespace or
 * an opening bracket (not inside URLs or times) and needs two characters.
 */
export function activeShortcodeQuery(text, caret) {
  const before = String(text).slice(0, caret);
  const m = /(^|[\s([{])(:([a-z0-9_+-]{2,32}))$/i.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length, query: m[3].toLowerCase() };
}

/** Replace text[start..caret] with `value` and a following space. */
export function applyShortcode(text, caret, start, value) {
  const s = String(text);
  const after = s.slice(caret);
  const sep = /^\s/.test(after) ? '' : ' ';
  const next = s.slice(0, start) + value + sep + after;
  return { text: next, caret: start + value.length + sep.length };
}

/** Insert `value` over the selection [start, end). */
export function insertAt(text, start, end, value) {
  const s = String(text);
  const a = Math.max(0, Math.min(start ?? s.length, s.length));
  const b = Math.max(a, Math.min(end ?? a, s.length));
  return { text: s.slice(0, a) + value + s.slice(b), caret: a + value.length };
}

// ---------------------------------------------------------------- rendering custom

/**
 * Split text into [{type:'text', text}, {type:'emoji', name, text}] where
 * `:name:` is a custom emoji that `has(name)` knows. Unknown names stay text.
 */
export function splitCustomEmoji(text, has) {
  const s = String(text);
  const out = [];
  const re = /:([a-z0-9_-]{2,32}):/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (!has(m[1])) {
      // Let the closing colon start the next match (":a:b:" with only b known).
      re.lastIndex = m.index + m[0].length - 1;
      continue;
    }
    if (m.index > last) out.push({ type: 'text', text: s.slice(last, m.index) });
    out.push({ type: 'emoji', name: m[1], text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ type: 'text', text: s.slice(last) });
  return out;
}

/** The custom emoji name a reaction refers to (`:name:`), or null. */
export function customReactionName(reaction) {
  const m = /^:([a-z0-9_-]{2,32}):$/.exec(String(reaction || ''));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- registry

/** Retry a failed list fetch no sooner than this. */
export const LIST_RETRY_MS = 30_000;

/**
 * The sidecar's custom emoji. Images are fetched with the bearer token
 * (api.emojiImage) and kept as blob: URLs until reset() on sign-out.
 *
 *   ensureLoaded() / refresh()   fetch the list
 *   names(), has(name)            what exists
 *   url(name)                     blob URL or null (starts loading)
 *   failed(name)                  the image could not be fetched
 *   upload(name, file), remove(name)
 *   reset()                       forget everything, revoke every URL
 *   rev                           bumps on every change (render signatures)
 */
export function createCustomEmoji({ api, createObjectURL, revokeObjectURL, onChange = () => {}, now = () => Date.now() }) {
  let entries = new Map(); // name -> {name, uploader, ts}
  let loaded = false;
  let loading = null;
  let failedAt = null;
  let generation = 0;
  let rev = 0;

  const changed = () => {
    rev += 1;
    onChange();
  };

  // Keyed by name and upload time, so a re-upload under the same name is
  // fetched afresh.
  const keyOf = (e) => `${e.name}\n${e.ts || ''}`;
  const blobs = createBlobCache({
    fetchBlob: (key) => api.emojiImage(key.split('\n')[0]),
    createObjectURL,
    revokeObjectURL,
    onChange: changed,
  });

  async function refresh() {
    if (loading) return loading;
    const gen = generation;
    loading = (async () => {
      try {
        const data = await api.emojiList();
        if (gen !== generation) return;
        const next = new Map();
        for (const e of data?.emoji || []) {
          if (e && typeof e.name === 'string' && CUSTOM_NAME_RE.test(e.name)) {
            next.set(e.name, { name: e.name, uploader: String(e.uploader || ''), ts: String(e.ts || '') });
          }
        }
        entries = next;
        loaded = true;
        failedAt = null;
      } catch (e) {
        if (gen === generation) failedAt = now();
        throw e;
      } finally {
        if (gen === generation) {
          loading = null;
          changed();
        }
      }
    })();
    return loading;
  }

  return {
    get rev() {
      return rev;
    },
    get loaded() {
      return loaded;
    },
    /** Load the list once (and again after a failure, at most every LIST_RETRY_MS). */
    ensureLoaded() {
      if (loaded || loading) return;
      if (failedAt !== null && now() - failedAt < LIST_RETRY_MS) return;
      refresh().catch(() => {});
    },
    refresh,
    names: () => [...entries.keys()].sort(),
    has: (name) => entries.has(name),
    entry: (name) => entries.get(name) || null,
    url(name) {
      const e = entries.get(name);
      return e ? blobs.get(keyOf(e)) : null;
    },
    failed(name) {
      const e = entries.get(name);
      return Boolean(e && blobs.failed(keyOf(e)));
    },
    async upload(name, file) {
      const created = await api.uploadEmoji(name, file);
      await refresh().catch(() => {});
      return created;
    },
    async remove(name) {
      await api.deleteEmoji(name);
      await refresh().catch(() => {});
    },
    /** Sign-out: forget the list and revoke every blob URL. */
    reset() {
      generation += 1;
      entries = new Map();
      loaded = false;
      loading = null;
      failedAt = null;
      blobs.revokeAll();
      changed();
    },
    get size() {
      return blobs.size;
    },
  };
}
