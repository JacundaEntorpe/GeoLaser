/* ============================================================
   GeoLaser — cinemática da máquina
   Carregado DEPOIS de config.js e da math.js, e ANTES de calibracao.js.

   O caminho de um destino até os motores tem duas etapas separadas:

       lat/lon ──(calibração, calibracao.js)──► ponto no PLANO da mesa
       plano   ──(modelo da máquina, aqui)───► passos do motor 1 e 2

   A calibração é sempre uma transformação afim (mapa de papel → mesa).
   O modelo é o que muda com o hardware: na mesa cartesiana atual o plano
   JÁ É medido em passos (identidade); num SCARA o plano é em mm e a conta
   para virar passos é a cinemática inversa do braço.

   O ESP não muda: ele continua lendo maquina/alvoX e maquina/alvoY como
   passos absolutos do motor 1 e do motor 2. Toda a conta fica no site.

   No banco:
       maquina/modeloAtivo        -> id do modelo em uso ('cartesiana' = embutido)
       maquina/modelos/<id>       -> {nome, unidade, parametros, inversa,
                                      direta, limites:{m1:{min,max}, m2:{min,max}}}
   ============================================================ */

const ID_CARTESIANA = 'cartesiana';

// O modelo de sempre. Não mora no banco: assim a máquina atual funciona
// mesmo que ninguém nunca abra a tela de modelos, e não tem como alguém
// apagá-lo por engano.
const MODELO_CARTESIANO = {
    nome: 'Cartesiana XY (mesa atual)',
    unidade: 'passo',
    limites: { m1: { min: 0, max: PASSOS_MAX_X }, m2: { min: 0, max: PASSOS_MAX_Y } }
};

// Ponto de partida para o SCARA. São só fórmulas de exemplo: os números
// (braços, passos por volta, ângulo no zero) dependem da máquina montada.
const EXEMPLO_SCARA = {
    nome: 'SCARA',
    unidade: 'mm',
    parametros:
`# Medidas do braço e dos motores. Valem para as duas fórmulas.
L1 = 200                 # ombro -> cotovelo (mm)
L2 = 150                 # cotovelo -> laser (mm)

passosPorVolta1 = 200 * 16 * 4   # passos/volta x micropasso x redução
passosPorVolta2 = 200 * 16 * 4
passosPorRad1 = passosPorVolta1 / (2 * pi)
passosPorRad2 = passosPorVolta2 / (2 * pi)

# Ângulo (rad) de cada junta quando o motor está em 0 passos (após o homing)
zero1 = 0
zero2 = 0

cotovelo = 1             # 1 ou -1: para que lado o cotovelo dobra`,
    inversa:
`# Entra: x, y  (mm no plano da mesa, origem no eixo do ombro)
# Sai:   m1, m2 (passos absolutos de cada motor)
c2 = (x^2 + y^2 - L1^2 - L2^2) / (2 * L1 * L2)
t2 = cotovelo * acos(c2)
t1 = atan2(y, x) - atan2(L2 * sin(t2), L1 + L2 * cos(t2))
m1 = (t1 - zero1) * passosPorRad1
m2 = (t2 - zero2) * passosPorRad2`,
    direta:
`# Entra: m1, m2 (passos)
# Sai:   x, y  (mm)
t1 = m1 / passosPorRad1 + zero1
t2 = m2 / passosPorRad2 + zero2
x = L1 * cos(t1) + L2 * cos(t1 + t2)
y = L1 * sin(t1) + L2 * sin(t1 + t2)`,
    // m1: ±90° em torno do zero; m2: 0 a ~150° (cotovelo nunca estica 100%)
    limites: { m1: { min: -3200, max: 3200 }, m2: { min: 0, max: 5300 } }
};

// ---------- MOTOR DE FÓRMULAS ----------
// As fórmulas vêm do banco, e o banco aceita escrita sem login. Por isso
// elas NÃO são JavaScript (new Function deixaria qualquer um rodar código no
// totem): são expressões da math.js, que não alcança nada fora da conta.
// Mesmo assim tiramos do alcance as funções que mexem no próprio interpretador,
// como manda a documentação de segurança da math.js.
const Formula = (function () {
    if (typeof math === 'undefined') return null;
    const mj = math.create(math.all);
    const compilar = mj.compile;
    const typeOf = mj.typeOf;
    const paraNumero = mj.number;
    const bloqueado = function () { throw new Error('função desabilitada'); };
    mj.import({
        import: bloqueado, createUnit: bloqueado, evaluate: bloqueado,
        parse: bloqueado, simplify: bloqueado, derivative: bloqueado,
        compile: bloqueado, resolve: bloqueado, reviver: bloqueado
    }, { override: true });
    return { compilar: compilar, typeOf: typeOf, paraNumero: paraNumero };
})();

// Roda um bloco já compilado e devolve as variáveis pedidas como números.
// Número complexo é o caso clássico de ponto fora do alcance do braço:
// acos de algo maior que 1. Isso não é erro da fórmula, é o ponto que não dá.
function rodarFormula(compilado, base, entradas, saidas) {
    // Map e não objeto: é o escopo que a math.js aceita sem ressalvas, e
    // assim as variáveis da fórmula nunca encostam em propriedades de Object.
    const escopo = new Map(base);
    for (const k in entradas) escopo.set(k, entradas[k]);
    try {
        compilado.evaluate(escopo);
    } catch (e) {
        // O complexo costuma estourar uma linha depois de nascer, dentro de
        // atan2 ou de uma comparação, com uma mensagem ilegível.
        if (/Complex/.test(e.message)) {
            return { erro: 'ponto fora do alcance da máquina (a conta deu número complexo)', inalcancavel: true };
        }
        return { erro: e.message };
    }
    const r = {};
    for (const nome of saidas) {
        let v = escopo.get(nome);
        if (v === undefined) return { erro: 'a fórmula não define "' + nome + '"' };
        const tipo = Formula.typeOf(v);
        if (tipo === 'Complex') {
            return { erro: nome + ' deu número complexo — ponto fora do alcance da máquina', inalcancavel: true };
        }
        if (tipo === 'BigNumber' || tipo === 'Fraction' || tipo === 'boolean') v = Formula.paraNumero(v);
        if (typeof v !== 'number') return { erro: nome + ' não é um número (deu ' + tipo + ')' };
        if (!isFinite(v)) return { erro: nome + ' não é finito', inalcancavel: true };
        r[nome] = v;
    }
    return r;
}

function normalizarLimites(l) {
    const num = (v, padrao) => (typeof v === 'number' && isFinite(v)) ? v : padrao;
    l = l || {};
    const m1 = l.m1 || {}, m2 = l.m2 || {};
    return {
        m1: { min: num(m1.min, 0), max: num(m1.max, 0) },
        m2: { min: num(m2.min, 0), max: num(m2.max, 0) }
    };
}

// Transforma a definição (texto) num objeto com as duas conversões prontas.
// Nunca lança: um modelo quebrado volta com `erro` preenchido e conversões
// que recusam tudo, para nenhuma tela mandar a máquina para um lugar inventado.
function compilarModelo(id, def) {
    def = def || {};
    const m = {
        id: id,
        nome: def.nome || id,
        unidade: def.unidade || (id === ID_CARTESIANA ? 'passo' : 'mm'),
        def: def,
        cartesiana: id === ID_CARTESIANA,
        limites: normalizarLimites(def.limites),
        erro: null,
        pronto: true,
        area: null
    };
    const recusa = () => ({ erro: m.erro });
    m.paraMotores = recusa;
    m.paraPlano = recusa;

    if (m.cartesiana) {
        m.paraMotores = (x, y) => ({ m1: x, m2: y });
        m.paraPlano = (a, b) => ({ x: a, y: b });
        m.area = { xMin: 0, xMax: PASSOS_MAX_X, yMin: 0, yMax: PASSOS_MAX_Y };
        return m;
    }

    if (!Formula) {
        m.erro = 'A biblioteca de fórmulas (math.js) não carregou — sem internet?';
        return m;
    }

    let cp, ci, cd;
    try { cp = Formula.compilar(def.parametros || '0'); }
    catch (e) { m.erro = 'Erro nos parâmetros: ' + e.message; return m; }
    try { ci = Formula.compilar(def.inversa || ''); }
    catch (e) { m.erro = 'Erro na fórmula inversa: ' + e.message; return m; }
    try { cd = Formula.compilar(def.direta || ''); }
    catch (e) { m.erro = 'Erro na fórmula direta: ' + e.message; return m; }

    const base = new Map();
    try { cp.evaluate(base); }
    catch (e) { m.erro = 'Erro ao calcular os parâmetros: ' + e.message; return m; }

    m.paraMotores = (x, y) => rodarFormula(ci, base, { x: x, y: y }, ['m1', 'm2']);
    m.paraPlano = (a, b) => rodarFormula(cd, base, { m1: a, m2: b }, ['x', 'y']);

    const L = m.limites;
    if (!(L.m1.max > L.m1.min) || !(L.m2.max > L.m2.min)) {
        m.erro = 'Os limites dos motores precisam ter máximo maior que mínimo.';
        m.paraMotores = recusa;
        m.paraPlano = recusa;
        return m;
    }

    // A área de trabalho não é digitada: sai da fórmula direta varrendo o curso
    // dos dois motores. É ela que dá escala ao desenho do painel e à checagem
    // de qualidade da calibração.
    const amostra = amostrarAreaDeTrabalho(m, 36);
    m.amostras = amostra.pontos;
    m.area = amostra.area;
    if (!m.area) {
        m.erro = 'A fórmula direta não devolveu nenhum ponto válido dentro dos limites dos motores' +
                 (amostra.primeiroErro ? ' (' + amostra.primeiroErro + ')' : '') + '.';
        m.paraMotores = recusa;
        m.paraPlano = recusa;
    }
    return m;
}

function amostrarAreaDeTrabalho(m, n) {
    const L = m.limites;
    const pontos = [];
    let primeiroErro = null;
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i <= n; i++) {
        for (let j = 0; j <= n; j++) {
            const a = L.m1.min + (L.m1.max - L.m1.min) * i / n;
            const b = L.m2.min + (L.m2.max - L.m2.min) * j / n;
            const p = m.paraPlano(a, b);
            if (p.erro) { if (!primeiroErro) primeiroErro = p.erro; continue; }
            pontos.push({ m1: a, m2: b, x: p.x, y: p.y });
            if (p.x < xMin) xMin = p.x; if (p.x > xMax) xMax = p.x;
            if (p.y < yMin) yMin = p.y; if (p.y > yMax) yMax = p.y;
        }
    }
    const area = (pontos.length && xMax > xMin && yMax > yMin)
        ? { xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax } : null;
    return { pontos: pontos, area: area, primeiroErro: primeiroErro };
}

// ---------- MODELO EM USO ----------
// Começa como cartesiano mas NÃO pronto: até o banco dizer qual modelo está
// ativo, nenhuma tela converte coordenada em passos. Sem isso, um toque no
// totem logo ao abrir mandaria passos cartesianos para um braço SCARA.
let modelo = compilarModelo(ID_CARTESIANA, MODELO_CARTESIANO);
modelo.pronto = false;

function ouvirModelo(db, aoMudar) {
    let refDef = null;
    const aplicar = (m) => {
        modelo = m;
        ajustarProporcaoMesa();
        if (aoMudar) aoMudar(modelo);
    };
    db.ref('maquina/modeloAtivo').on('value', snap => {
        const id = snap.val() || ID_CARTESIANA;
        if (refDef) { refDef.off(); refDef = null; }
        if (id === ID_CARTESIANA) return aplicar(compilarModelo(ID_CARTESIANA, MODELO_CARTESIANO));
        refDef = db.ref('maquina/modelos/' + id);
        refDef.on('value', s => {
            const def = s.val();
            if (def) return aplicar(compilarModelo(id, def));
            const quebrado = compilarModelo(id, { nome: id });
            quebrado.erro = 'O modelo ativo ("' + id + '") não existe mais no banco.';
            quebrado.paraMotores = quebrado.paraPlano = () => ({ erro: quebrado.erro });
            quebrado.area = null;
            aplicar(quebrado);
        });
    });
}

// ---------- CURSO DOS MOTORES ----------
// `p` no formato que o resto do site usa para passos: {x: motor1, y: motor2}.
function foraDoCurso(p) {
    if (!p || p.inalcancavel) return true;
    if (!isFinite(p.x) || !isFinite(p.y)) return true;
    const L = modelo.limites;
    return p.x < L.m1.min || p.x > L.m1.max || p.y < L.m2.min || p.y > L.m2.max;
}

function rotulosMotores() {
    return modelo.cartesiana
        ? { m1: 'X', m2: 'Y', longo1: 'Eixo X', longo2: 'Eixo Y' }
        : { m1: 'M1', m2: 'M2', longo1: 'Motor 1', longo2: 'Motor 2' };
}

function descreverCurso() {
    const L = modelo.limites, r = rotulosMotores();
    return r.m1 + ' ' + L.m1.min + '–' + L.m1.max + ', ' + r.m2 + ' ' + L.m2.min + '–' + L.m2.max;
}

// ---------- DESENHO DA MESA (painel) ----------
// O radar do painel desenha o PLANO, não os passos crus: num SCARA os passos
// são ângulos, e espalhá-los num quadrado não teria nada a ver com a mesa.
// Na cartesiana dá exatamente o desenho de antes (plano = passos, área = curso).
function planoParaPercent(x, y) {
    const a = modelo.area;
    if (!a) return null;
    let px = (x - a.xMin) / (a.xMax - a.xMin) * 100;
    let py = (y - a.yMin) / (a.yMax - a.yMin) * 100;
    if (INVERTER_X) px = 100 - px;
    if (INVERTER_Y) py = 100 - py;
    return { x: px, y: py };
}

function percentParaPlano(px, py) {
    const a = modelo.area;
    if (!a) return null;
    if (INVERTER_X) px = 100 - px;
    if (INVERTER_Y) py = 100 - py;
    return { x: a.xMin + px / 100 * (a.xMax - a.xMin),
             y: a.yMin + py / 100 * (a.yMax - a.yMin) };
}

function passosParaPercent(m1, m2) {
    const p = modelo.paraPlano(m1, m2);
    return p.erro ? null : planoParaPercent(p.x, p.y);
}

// Mantém o radar com a proporção da área de trabalho, para um deslocamento
// igual em X e em Y aparecer igual na tela.
function ajustarProporcaoMesa() {
    const a = modelo.area;
    if (!a) return;
    document.documentElement.style.setProperty(
        '--proporcao-mesa', (a.xMax - a.xMin) + ' / ' + (a.yMax - a.yMin));
}
ajustarProporcaoMesa();
