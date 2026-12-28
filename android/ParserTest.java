package cn.groupguard.receipts;

public class ParserTest {
    private static int tests;
    private static void check(int expected, String channel, String title, String body) {
        tests++;
        if (Parser.cents(channel, title, body) != expected)
            throw new AssertionError("Unexpected parser result for case " + tests);
    }
    public static void main(String[] args) {
        check(100,"wechat","微信收款助手","[3条]微信收款助手: 微信支付收款1.00元(朋友到店)");
        check(100,"wechat","微信支付","[12条]微信收款助手：微信支付收款￥1元（朋友到店）");
        check(301,"wechat","微信支付","微信收款3.01元");
        check(1,"wechat","微信收款商业版","收款到账0.01元");
        check(13,"alipay","你已成功收款0.13元（新顾客消费）","已开通笔笔转入余额宝…");
        check(13,"alipay","你已成功收款0.13元","支付宝到账100元");
        check(13,"alipay","成功收款0.13元",null);
        check(2550,"alipay","支付宝","支付宝到账 25.5元");
        check(100000000,"alipay","收钱到账","收款到账1000000元");
        check(100,"wechat","微信收款助手","微信支付收款1.00元（老顾客消费）");
        check(100,"wechat","微信支付","微信支付收款1.00元 老顾客");
        check(13,"alipay","你已成功收款0.13元（老顾客）","");
        check(80,"alipay","支付宝","收款到账0.80元（老顾客）");
        check(80,"alipay","支付宝","收款到账0.80元"+"客".repeat(60));
        check(0,"alipay","支付宝","收款到账0.80元"+"客".repeat(61));
        check(0,"wechat","微信支付","微信支付收款1元\n老顾客");
        check(0,"wechat","朋友","微信收款3.01元");
        check(0,"wechat","微信支付","收款到账元");
        check(0,"wechat","微信支付","收款到账0.019元");
        check(0,"wechat","微信支付","退款到账10.00元");
        check(0,"wechat","微信收款助手","[1条]朋友: 微信支付收款1.00元(朋友到店)");
        check(0,"wechat","微信收款助手","微信支付收款1.00元（已退款）");
        check(0,"wechat","微信收款助手","微信支付收款1.00元 微信收款10元");
        check(0,"wechat","微信支付","支付宝到账10元");
        check(0,"alipay","支付宝","微信支付收款1元");
        check(0,"alipay","你已成功收款0.13元，已撤销","收款到账9元");
        check(0,"alipay","你已成功收款0.13元\n退款到账0.13元","");
        check(0,"alipay","模拟成功收款1元","");
        check(0,"alipay","你已成功收款0元","");
        check(0,"alipay","成功收款1000000.01元","");
        check(0,"alipay","成功收款-3元","");
        check(0,"alipay","成功收款3e5元","");
        check(0,"alipay","成功收款99999999元","");
        check(0,"unknown","成功收款1元","");
        check(0,null,null,null);
        System.out.println(tests+" parser checks passed");
    }
}
