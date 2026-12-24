package dev.reinkit.companion.ui

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PinyinLexiconTest {
    private val dictionary = File("src/main/assets/pinyin.txt").inputStream().use(::PinyinLexicon)

    @Test
    fun predictsWordsAndSegmentsPhrases() {
        for ((letters, expected) in mapOf(
            "nihao" to "你好",
            "nihaoshijie" to "你好世界",
            "zhongwenpinyin" to "中文拼音",
            "woaizhongguo" to "我爱中国",
            "shurufa" to "输入法",
            "nv" to "女",
            "xian" to "先",
            "xi'an" to "西安",
        )) {
            assertEquals(PinyinLexicon.Candidate(expected, ""), dictionary.candidates(letters).first(), letters)
        }
    }

    @Test
    fun selectsPrefixesAndHomophonesWithoutLosingTheSuffix() {
        val choices = dictionary.candidates("nihaoshijie")
        assertTrue(PinyinLexicon.Candidate("你好", "shijie") in choices)
        assertTrue(PinyinLexicon.Candidate("你", "haoshijie") in choices)
        val shi = dictionary.candidates("shi")
        assertTrue(shi.size > 4)
        assertTrue(PinyinLexicon.Candidate("试", "") in shi)
        assertEquals(shi.size, shi.distinctBy { it.word }.size)
        assertTrue(dictionary.candidates("sh").any { it.word == "是" })
        assertTrue(dictionary.candidates("vv").isEmpty())
        assertTrue(dictionary.candidates("").isEmpty())
    }

    @Test
    fun onlyPunctuationChangesWidth() {
        val keys = ",.!?:;()[]<>\\@+-=012a"
        assertEquals(keys, keys.map { punctuation(it, false) }.joinToString(""))
        assertEquals("，。！？：；（）【】《》、＠＋－＝012a", keys.map { punctuation(it, true) }.joinToString(""))
    }
}
