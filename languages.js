/* LANGUAGES — the single source of truth for every language dropdown in the app.
 *
 * Format: [ISO 639-1 code, full international English name, flag emoji].
 * The array is already sorted by the English name, so every dropdown in the app
 * (Settings, Reader, Quiz, the Language dialog) shows exactly the same order.
 * Used by: interface language (Settings), native language, book language (reader settings panel),
 *          the "Language" dialog, the study-language list and the dictionary management block.
 * Edit ONLY this file to add or rename a language — never a local copy elsewhere.
 */
var LANGUAGES = [
  ['af', 'Afrikaans', '🇿🇦'],
  ['sq', 'Albanian', '🇦🇱'],
  ['am', 'Amharic', '🇪🇹'],
  ['ar', 'Arabic', '🇸🇦'],
  ['hy', 'Armenian', '🇦🇲'],
  ['az', 'Azerbaijani', '🇦🇿'],
  ['eu', 'Basque', '🇪🇸'],
  ['be', 'Belarusian', '🇧🇾'],
  ['bn', 'Bengali', '🇧🇩'],
  ['bs', 'Bosnian', '🇧🇦'],
  ['bg', 'Bulgarian', '🇧🇬'],
  ['my', 'Burmese', '🇲🇲'],
  ['ca', 'Catalan', '🇪🇸'],
  ['zh', 'Chinese', '🇨🇳'],
  ['co', 'Corsican', '🇫🇷'],
  ['hr', 'Croatian', '🇭🇷'],
  ['cs', 'Czech', '🇨🇿'],
  ['da', 'Danish', '🇩🇰'],
  ['nl', 'Dutch', '🇳🇱'],
  ['en', 'English', '🇬🇧'],
  ['eo', 'Esperanto', '🌍'],
  ['et', 'Estonian', '🇪🇪'],
  ['fi', 'Finnish', '🇫🇮'],
  ['fr', 'French', '🇫🇷'],
  ['fy', 'Frisian', '🇳🇱'],
  ['gl', 'Galician', '🇪🇸'],
  ['ka', 'Georgian', '🇬🇪'],
  ['de', 'German', '🇩🇪'],
  ['el', 'Greek', '🇬🇷'],
  ['gu', 'Gujarati', '🇮🇳'],
  ['ht', 'Haitian Creole', '🇭🇹'],
  ['ha', 'Hausa', '🇳🇬'],
  ['he', 'Hebrew', '🇮🇱'],
  ['hi', 'Hindi', '🇮🇳'],
  ['hu', 'Hungarian', '🇭🇺'],
  ['is', 'Icelandic', '🇮🇸'],
  ['ig', 'Igbo', '🇳🇬'],
  ['id', 'Indonesian', '🇮🇩'],
  ['ga', 'Irish', '🇮🇪'],
  ['it', 'Italian', '🇮🇹'],
  ['ja', 'Japanese', '🇯🇵'],
  ['jv', 'Javanese', '🇮🇩'],
  ['kn', 'Kannada', '🇮🇳'],
  ['kk', 'Kazakh', '🇰🇿'],
  ['km', 'Khmer', '🇰🇭'],
  ['rw', 'Kinyarwanda', '🇷🇼'],
  ['ko', 'Korean', '🇰🇷'],
  ['ku', 'Kurdish', '🇮🇶'],
  ['ky', 'Kyrgyz', '🇰🇬'],
  ['lo', 'Lao', '🇱🇦'],
  ['la', 'Latin', '🇻🇦'],
  ['lv', 'Latvian', '🇱🇻'],
  ['lt', 'Lithuanian', '🇱🇹'],
  ['lb', 'Luxembourgish', '🇱🇺'],
  ['mk', 'Macedonian', '🇲🇰'],
  ['ms', 'Malay', '🇲🇾'],
  ['ml', 'Malayalam', '🇮🇳'],
  ['mt', 'Maltese', '🇲🇹'],
  ['mi', 'Maori', '🇳🇿'],
  ['mr', 'Marathi', '🇮🇳'],
  ['mn', 'Mongolian', '🇲🇳'],
  ['ne', 'Nepali', '🇳🇵'],
  ['no', 'Norwegian', '🇳🇴'],
  ['fa', 'Persian', '🇮🇷'],
  ['pl', 'Polish', '🇵🇱'],
  ['pt', 'Portuguese', '🇵🇹'],
  ['pa', 'Punjabi', '🇮🇳'],
  ['ro', 'Romanian', '🇷🇴'],
  ['ru', 'Russian', '🇷🇺'],
  ['sr', 'Serbian', '🇷🇸'],
  ['si', 'Sinhala', '🇱🇰'],
  ['sk', 'Slovak', '🇸🇰'],
  ['sl', 'Slovenian', '🇸🇮'],
  ['so', 'Somali', '🇸🇴'],
  ['es', 'Spanish', '🇪🇸'],
  ['sw', 'Swahili', '🇰🇪'],
  ['sv', 'Swedish', '🇸🇪'],
  ['ta', 'Tamil', '🇮🇳'],
  ['te', 'Telugu', '🇮🇳'],
  ['th', 'Thai', '🇹🇭'],
  ['tr', 'Turkish', '🇹🇷'],
  ['uk', 'Ukrainian', '🇺🇦'],
  ['ur', 'Urdu', '🇵🇰'],
  ['uz', 'Uzbek', '🇺🇿'],
  ['vi', 'Vietnamese', '🇻🇳'],
  ['cy', 'Welsh', '🏴󠁧󠁢󠁷󠁬󠁳󠁣󠁴󠁿'],
  ['yo', 'Yoruba', '🇳🇬'],
  ['zu', 'Zulu', '🇿🇦']
];

/** code → LANGUAGES index, used to keep every dropdown in the same order. */
var LANGUAGE_ORDER = {};
LANGUAGES.forEach(function (l, i) { LANGUAGE_ORDER[l[0]] = i; });

/** code → full English name (falls back to the upper-case code). */
function languageEnglishName(code) {
  code = String(code || '').toLowerCase();
  for (var i = 0; i < LANGUAGES.length; i++) if (LANGUAGES[i][0] === code) return LANGUAGES[i][1];
  return String(code || '').toUpperCase();
}

/** code → flag emoji (falls back to a neutral flag). */
function languageFlag(code) {
  code = String(code || '').toLowerCase();
  for (var i = 0; i < LANGUAGES.length; i++) if (LANGUAGES[i][0] === code) return LANGUAGES[i][2] || '🏳️';
  return '🏳️';
}

/** Flag + name, the label used by every language list in the app. */
function languageLabel(code) {
  return languageFlag(code) + ' ' + languageEnglishName(code);
}

/** Sorts language codes by the shared LANGUAGES order; unknown codes go last (alphabetically). */
function sortLanguageCodes(codes) {
  return (codes || []).slice().sort(function (a, b) {
    var ia = LANGUAGE_ORDER[String(a).toLowerCase()], ib = LANGUAGE_ORDER[String(b).toLowerCase()];
    if (ia != null && ib != null) return ia - ib;
    if (ia != null) return -1;
    if (ib != null) return 1;
    return String(a).localeCompare(String(b));
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    LANGUAGES: LANGUAGES,
    languageEnglishName: languageEnglishName,
    languageFlag: languageFlag,
    languageLabel: languageLabel,
    sortLanguageCodes: sortLanguageCodes
  };
}
