package cn.groupguard.receipts;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class Parser {
    private static final Pattern WECHAT_TITLE = Pattern.compile("微信支付|微信收款助手|微信收款商业版");
    private static final Pattern ALIPAY_TITLE = Pattern.compile("支付宝|支付宝收款|收款到账|收钱到账|支付宝到账");
    private static final String AMOUNT =
        "[ \\t]*[¥￥]?([0-9]{1,7})(?:\\.([0-9]{1,2}))?[ \\t]*元";
    private static final String COMMON =
        "(?:收款到账|收钱到账|成功收款|二维码收款到账|收款码到账)";
    // Restrict wrappers to receipt formats. Never scan arbitrary messages for an amount.
    private static final Pattern WECHAT = Pattern.compile(
        "(?:\\[[1-9][0-9]{0,3}条\\][ \\t]*)?(?:微信收款助手[:：][ \\t]*)?" +
        "(?:微信支付收款|微信收款|(?:微信支付[ \\t]*)?" + COMMON + ")" +
        AMOUNT + ".{0,60}");
    private static final Pattern ALIPAY = Pattern.compile(
        "(?:你已成功收款|支付宝到账|(?:支付宝[ \\t]*)?" + COMMON + ")" +
        AMOUNT + ".{0,60}");
    private static final Pattern UNSAFE = Pattern.compile(
        "退款|退回|已退|撤销|撤回|失败|取消|未到账|[0-9][ \\t]*元");
    static int cents(String channel, String title, String body) {
        if (title == null || title.length() > 128) return 0;
        title = title.trim();
        Matcher m;
        if ("wechat".equals(channel) && WECHAT_TITLE.matcher(title).matches()) {
            if (body == null || body.length() > 256) return 0;
            m = WECHAT.matcher(body.trim());
        } else if ("alipay".equals(channel)) {
            // Personal QR receipts put the amount in the title and promotions in the body.
            if (ALIPAY_TITLE.matcher(title).matches()) {
                if (body == null || body.length() > 256) return 0;
                m = ALIPAY.matcher(body.trim());
            } else {
                m = ALIPAY.matcher(title);
            }
        } else return 0;
        if (!m.matches()) return 0;
        String text = m.group();
        if (UNSAFE.matcher(text.substring(text.indexOf('元') + 1)).find()) return 0;
        int n = Integer.parseInt(m.group(1)) * 100;
        if (m.group(2) != null) n += Integer.parseInt((m.group(2) + "0").substring(0, 2));
        return n <= 100000000 ? n : 0;
    }
}
