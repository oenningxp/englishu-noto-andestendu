// Contas só do Englishu (sem Gothic e sem 2FA). Criadas uma vez no banco; trocar a senha depois não é desfeito.
// Nova conta: gere sal e hash com hashPassword("123456") de auth.js e acrescente a linha aqui.
export const LOCAL_SEED = [ // [usuário, nome, sal, hash] — senha inicial 123456
  ["amanda", "Amanda", "IVtA-yVTw6GDiqV5ntMtqg", "Xz49UbEDmMj2O1SCvdaKYigKNR4C__Pe1nAxeF3q7WU"],
  ["leticia", "Letícia", "U_pce0s5mmcfC5-6-23DVw", "313RERWVfy-aai1Tmhjrpm98N-svj8oKjjGvt_tJXSU"],
  ["isabella", "Isabella", "UbVGzzpJnILi0ORYdE6V6Q", "uDaGIZdCNY6Oq2wbS9JepDvGSOkf3AQQDBCOeLo4cBs"],
  ["liane", "Liane", "FKc_Po98-5bXdLDs-T8Liw", "Vm2NvHzDnJucmkp0_ivY1nATASwy0QK9ggqnp2dkcHg"],
  ["manoel", "Manoel", "z2kK5JIM__qcpEhJiHd0RA", "MhLM84SWtlxXd2r32t9xtknCbQwzgMcBA2FrucacWbU"],
  ["vitoria", "Vitória", "ffh1RfARQQxEo7J1dNOnig", "1svgiDcsbht7nzTtRG7Heuwjd7XOIj6X7zn98MQ2GUw"],
  ["maria", "Maria", "5NOlWu5TItRRth4LBv3jmA", "cVTUBTeKJ61DvZ3Jdxv46B9UEP2yucv3QuhWiY5AIH0"],
  ["wictor", "Wictor", "7uJWuM7MQlU2UxdKfFbrbQ", "OsbHBSoXmJZOPYLndgj4TdHuM6U6tI5YEcDL076Kroo"],
  ["rodrigo", "Rodrigo", "Lv7eKAldfKdNeNcQesyOGg", "zTGgxM9QgTNTlClw-dQmzNYkvtO80VbGsNn_THTF9Mg"],
  ["jackson", "Jackson", "6pOgwioFKrSKCGWNEYsH6w", "Gvz70r4biEK0WEoUrMnY7RHW3wCdJyM8GMTD212VmLU"],
  ["moreira", "Moreira", "UZ41XwaIHfwCaFTY_mMPPg", "87ikouf7ND8hWIU1lm6e5Ra3bjnKczRU6V0PKCINURQ"]
];
// apagadas (a pessoa já tinha conta do Gothic): somem a conta e as sessões abertas dela
export const LOCAL_REMOVED = ["victor"];
