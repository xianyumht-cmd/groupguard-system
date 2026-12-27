package cn.groupguard.receipts;
public class ParserTest {
    public static void main(String[] args) {
        assert Parser.cents("wechat","微信支付","微信收款3.01元")==301;
        assert Parser.cents("alipay","支付宝","支付宝到账 25.5元")==2550;
        assert Parser.cents("wechat","朋友","微信收款3.01元")==0;
        assert Parser.cents("wechat","微信支付","收款到账元")==0;
        assert Parser.cents("wechat","微信支付","收款到账0.019元")==0;
        assert Parser.cents("wechat","微信支付","退款到账10.00元")==0;
        System.out.println("Parser assertions passed");
    }
}
