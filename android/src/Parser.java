package cn.groupguard.receipts;

import java.util.regex.*;

final class Parser {
    private static final Pattern receipt = Pattern.compile(
        "^(?:微信支付|支付宝)?\\s*(?:微信支付收款|微信收款|收款到账|收钱到账|成功收款|支付宝到账|二维码收款到账|收款码到账)\\s*[¥￥]?([0-9]{1,7})(?:\\.([0-9]{1,2}))?\\s*元[。！!]?$");
    static int cents(String channel,String title,String body) {
        boolean wechat = channel.equals("wechat");
        if (!(wechat ? title.matches("微信支付|微信收款助手|微信收款商业版") :
                      title.matches("支付宝|支付宝收款|收钱到账|支付宝到账"))) return 0;
        Matcher m = receipt.matcher(body.trim());
        if (!m.matches()) return 0;
        int n = Integer.parseInt(m.group(1))*100;
        if(m.group(2)!=null) n+=Integer.parseInt((m.group(2)+"0").substring(0,2));
        return n<=100000000?n:0;
    }
}
