export const fictionalOfxSelection = {
  institutionOrg: 'Harbor Vale Test Bank',
  institutionId: '4456',
  bankId: '001001001',
  accountNumber: '4409-fictional',
  payrollPayeeId: 'FICTEMPLOYER',
  payrollName: 'Harbor Vale Fictional Payroll',
  usdChargeThresholdMinor: 50000,
};

export function fictionalOfxStatement(posted: string[], pending = '') {
  const source = fictionalOfxSelection;
  return `<?xml version="1.0" encoding="UTF-8"?>
<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>
<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>
<DTSERVER>20261204120000[0:GMT]</DTSERVER><LANGUAGE>ENG</LANGUAGE>
<FI><ORG>${source.institutionOrg}</ORG><FID>${source.institutionId}</FID></FI>
</SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><TRNUID>fixture</TRNUID>
<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS><STMTRS>
<CURDEF>USD</CURDEF>
<BANKACCTFROM><BANKID>${source.bankId}</BANKID><ACCTID>${source.accountNumber}</ACCTID><ACCTTYPE>CHECKING</ACCTTYPE></BANKACCTFROM>
<BANKTRANLIST><DTSTART>20261201000000</DTSTART><DTEND>20261204235959</DTEND>
${posted.join('\n')}
</BANKTRANLIST>
${pending}
<LEDGERBAL><BALAMT>7000.00</BALAMT><DTASOF>20261204074500</DTASOF></LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>`;
}

export function fictionalOfxRow(
  id: string,
  patch: { amount?: string; type?: string; date?: string; payeeId?: string; extra?: string } = {},
) {
  return `<STMTTRN>
<TRNTYPE>${patch.type ?? 'DIRECTDEP'}</TRNTYPE><DTPOSTED>${patch.date ?? '20261203063000[0:GMT]'}</DTPOSTED>
<TRNAMT>${patch.amount ?? '1250.03'}</TRNAMT><FITID>${id}</FITID>
${patch.extra ?? ''}
<PAYEEID>${patch.payeeId ?? fictionalOfxSelection.payrollPayeeId}</PAYEEID>
<NAME>${fictionalOfxSelection.payrollName}</NAME>
</STMTTRN>`;
}

export const fictionalOfxPending = `<BANKTRANLISTP><DTASOF>20261203050000</DTASOF>
<STMTTRNP><TRNTYPE>DIRECTDEP</TRNTYPE><DTTRAN>20261203053000</DTTRAN>
<TRNAMT>1250.03</TRNAMT><NAME>Harbor Vale Fictional Payroll</NAME></STMTTRNP></BANKTRANLISTP>`;
