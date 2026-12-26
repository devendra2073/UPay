<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Payment Request - %%merchant_name</title>
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    body { margin: 0 !important; padding: 0 !important; width: 100% !important; background-color: #0b132b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }

    @media only screen and (max-width: 600px) {
      .outer-wrapper { width: 100% !important; border-radius: 0 !important; }
      .content-padding { padding: 24px 20px !important; }
      .header-padding { padding: 22px 20px !important; }
      .amount-display { font-size: 32px !important; }
      .cta-btn { padding: 15px 20px !important; font-size: 15px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #0b132b;">

  <!-- Outer Canvas -->
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #0b132b;">
    <tr>
      <td align="center" style="padding: 36px 12px 56px 12px;">

        <!-- Main Card -->
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; background-color: #ffffff; border-radius: 14px; overflow: hidden; box-shadow: 0 20px 45px rgba(0, 0, 0, 0.35);" class="outer-wrapper">

          <!-- Brand Accent Strip -->
          <tr>
            <td style="height: 5px; background: linear-gradient(90deg, #0760F0 0%, #2B5AE2 55%, #06B6D4 100%); font-size: 0; line-height: 0;">&nbsp;</td>
          </tr>

          <!-- Merchant Header -->
          <tr>
            <td style="padding: 24px 32px 20px 32px; border-bottom: 1px solid #eef2f7;" class="header-padding">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td valign="middle" width="48" style="padding-right: 12px;">
                    <img src="%%merchant_logo" alt="%%merchant_name" width="44" height="44" style="display: block; width: 44px; height: 44px; border-radius: 10px; object-fit: cover; border: 1px solid #e2e8f0;" />
                  </td>
                  <td valign="middle">
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.7px; color: #64748b; display: block; margin-bottom: 2px;">Payment Request From</span>
                    <span style="font-size: 18px; font-weight: 800; color: #0f172a; letter-spacing: -0.3px;">%%merchant_name</span>
                  </td>
                  <td valign="middle" align="right">
                    <span style="display: inline-block; padding: 5px 11px; background-color: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; white-space: nowrap;">
                      &#9679; Pay Online
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Personalized Greeting & Amount Hero -->
          <tr>
            <td style="padding: 28px 32px 26px 32px; background: linear-gradient(180deg, #f8fafc 0%, #f1f5f9 100%); border-bottom: 1px solid #e2e8f0;" class="header-padding">
              <p style="margin: 0 0 18px 0; font-size: 14px; color: #334155; line-height: 21px;">
                Hi <strong style="color: #0f172a;">%%customer_name</strong>, <strong>%%merchant_name</strong> has shared a secure UPI payment link with you.
              </p>

              <!-- Amount Pill Card -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #dbeafe; border-radius: 12px; box-shadow: 0 4px 14px rgba(37, 99, 235, 0.08);">
                <tr>
                  <td align="center" style="padding: 22px 20px;">
                    <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.9px; color: #64748b; margin-bottom: 6px;">
                      Amount Payable
                    </div>
                    <div style="font-size: 38px; font-weight: 800; color: #0f172a; letter-spacing: -0.8px; line-height: 1.1;" class="amount-display">
                      &#8377;%%amount
                    </div>
                    <div style="font-size: 14px; font-weight: 700; color: #1e40af; margin-top: 10px;">
                      %%title
                    </div>
                    <div style="font-size: 12.5px; color: #64748b; margin-top: 4px; line-height: 18px;">
                      %%description
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Primary CTA Button -->
          <tr>
            <td align="center" style="padding: 28px 32px 8px 32px;" class="content-padding">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td align="center" style="border-radius: 10px; background: linear-gradient(135deg, #0760F0 0%, #2B5AE2 100%); box-shadow: 0 8px 20px rgba(7, 96, 240, 0.28);">
                    <a href="%%pay_url" target="_blank" class="cta-btn" style="display: block; width: 100%; padding: 16px 24px; font-size: 15px; font-weight: 700; color: #ffffff; text-decoration: none; text-align: center; letter-spacing: 0.2px; box-sizing: border-box;">
                      Pay &#8377;%%amount Now &rarr;
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 12px 0 0 0; font-size: 11.5px; color: #64748b;">
                Pay seamlessly using Paytm, PhonePe, Google Pay, BHIM, or any UPI app.
              </p>
            </td>
          </tr>

          <!-- Customer & Order Details -->
          <tr>
            <td style="padding: 20px 32px 24px 32px;" class="content-padding">
              <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.7px; color: #94a3b8; margin-bottom: 10px;">
                Payment &amp; Customer Details
              </div>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border: 1px solid #edf2f7; border-radius: 10px; overflow: hidden;">
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; background-color: #f8fafc; width: 42%;">Customer Name</td>
                  <td align="right" style="padding: 11px 14px; font-size: 13px; font-weight: 700; color: #0f172a; background-color: #f8fafc;">%%customer_name</td>
                </tr>
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; border-top: 1px solid #edf2f7;">Email Address</td>
                  <td align="right" style="padding: 11px 14px; font-size: 13px; font-weight: 600; color: #0f172a; border-top: 1px solid #edf2f7; word-break: break-all;">%%customer_email</td>
                </tr>
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; border-top: 1px solid #edf2f7;">Mobile Number</td>
                  <td align="right" style="padding: 11px 14px; font-size: 13px; font-weight: 600; color: #0f172a; border-top: 1px solid #edf2f7;">%%customer_mobile</td>
                </tr>
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; border-top: 1px solid #edf2f7;">Order Reference</td>
                  <td align="right" style="padding: 11px 14px; font-size: 12.5px; font-family: SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-weight: 700; color: #1e293b; border-top: 1px solid #edf2f7;">%%order_id</td>
                </tr>
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; border-top: 1px solid #edf2f7;">Payment Link ID</td>
                  <td align="right" style="padding: 11px 14px; font-size: 12.5px; font-family: SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-weight: 700; color: #2B5AE2; border-top: 1px solid #edf2f7;">%%link_id</td>
                </tr>
                <tr>
                  <td style="padding: 11px 14px; font-size: 13px; color: #64748b; border-top: 1px solid #edf2f7;">Created On</td>
                  <td align="right" style="padding: 11px 14px; font-size: 12.5px; font-weight: 600; color: #334155; border-top: 1px solid #edf2f7;">%%created_date</td>
                </tr>
              </table>

              <!-- Fallback URL -->
              <div style="margin-top: 18px; padding: 12px 14px; background-color: #f8fafc; border-radius: 8px; border: 1px dashed #cbd5e1;">
                <div style="font-size: 11px; font-weight: 700; color: #64748b; margin-bottom: 4px;">Button not working? Copy and open this link:</div>
                <a href="%%pay_url" target="_blank" style="font-size: 12px; color: #2B5AE2; word-break: break-all; text-decoration: none;">%%pay_url</a>
              </div>
            </td>
          </tr>

          <!-- Trust & Support Strip -->
          <tr>
            <td style="padding: 16px 32px 20px 32px; background-color: #f8fafc; border-top: 1px solid #e2e8f0;" class="content-padding">
              <p style="margin: 0 0 8px 0; font-size: 11.5px; font-weight: 700; color: #0f766e; text-align: center; letter-spacing: 0.2px;">
                &#128274; 256-Bit Encrypted &nbsp;&bull;&nbsp; &#9889; Instant UPI Verification &nbsp;&bull;&nbsp; &#10003; Verified Merchant
              </p>
              <p style="margin: 0; font-size: 12px; color: #64748b; line-height: 18px; text-align: center;">
                Questions about this request? Contact <strong>%%merchant_name</strong> at <a href="mailto:%%support_email" style="color: #2B5AE2; text-decoration: none; font-weight: 600;">%%support_email</a>.
              </p>
            </td>
          </tr>

        </table>

        <!-- Platform Footer -->
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; margin-top: 22px;">
          <tr>
            <td align="center" style="padding: 0 16px;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0">
                <tr>
                  <td valign="middle" style="font-size: 12px; color: #94a3b8; font-weight: 500; padding-right: 6px;">
                    Powered &amp; Secured by
                  </td>
                  <td valign="middle" style="font-size: 15px; font-weight: 800; color: #ffffff; letter-spacing: 0.4px;">
                    <span style="color: #3b82f6;">U</span>PAY
                  </td>
                </tr>
              </table>
              <p style="margin: 8px 0 0 0; font-size: 11px; color: #64748b; line-height: 16px;">
                If you weren&rsquo;t expecting this payment request from %%merchant_name, you can safely ignore this email.
              </p>
            </td>
          </tr>
        </table>

      </td>
    </tr>
  </table>

</body>
</html>
