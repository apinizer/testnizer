# Local WSDL fixtures (issue #339)

- `calc/` — `service.wsdl` is the root: a `wsdl:import` of `calc-interface.wsdl`
  (messages, portType, binding), and an inline schema that `xsd:include`s
  `xsd/calc-elements.xsd` (which includes `xsd/parts/operands.xsd`) and
  `xsd:import`s `xsd/common/money.xsd`. The example envelope of `Add` contains
  `firstOperand`, `secondOperand`, `amount` and `currency` only when every
  reference is followed.
- `two-roots/` — `orders.wsdl` (imports `orders-interface.wsdl`, so that one is
  not a root) and `billing.wsdl`: two root WSDLs.
- `plain/hello.txt` — a self-contained WSDL saved with a `.txt` extension.
- `not-wsdl/pom.xml` (root `<project>`) and `not-wsdl/process.bpmn.xml` (a BPMN
  `<bpmn:definitions>`, the right local name in the wrong namespace).

Folder / zip / security variants are built by the tests from these files.
