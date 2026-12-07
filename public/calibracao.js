/* ============================================================
   GeoLaser — núcleo da calibração geográfica
   Compartilhado pelo totem, pelo painel e pela calibração. Depende de:
   calib (objeto com p1/p2/p3) e de cinematica.js (o `modelo` em uso).

   A calibração liga lat/lon ao PLANO da mesa. Cada ponto de referência
   guarda os passos lidos dos motores; o modelo da máquina converte esses
   passos em posição no plano (fórmula direta) antes do ajuste. Na mesa
   cartesiana o plano é medido em passos e nada disso muda as contas.
   ============================================================ */

// Aproximação padrão usada só para exibir resolução em metros
const METROS_POR_GRAU_LAT = 111320;

// Tudo é expresso como uma transformação afim:
//     planoX = a*lon + b*lat + c
//     planoY = d*lon + e*lat + f
// Com 3 pontos os seis coeficientes são resolvidos de verdade, o que
// absorve rotação e cisalhamento (mapa torto em relação aos trilhos).
// Com 2 pontos usamos a mesma forma com b=0 e d=0, ou seja, assumimos
// que o mapa está alinhado. Assim a conversão tem UMA implementação só.
function calcularTransformacao() {
    if (!modelo.pronto || modelo.erro) return null;
    if (calibracaoDeOutroModelo()) return null;
    if (!calib.p1 || !calib.p2) return null;

    // Daqui para baixo p1..p3 já estão em coordenadas do plano.
    const p1 = pontoNoPlano(calib.p1), p2 = pontoNoPlano(calib.p2);
    const p3 = calib.p3 ? pontoNoPlano(calib.p3) : null;
    if (!p1 || !p2 || (calib.p3 && !p3)) return null;

    if (p3) {
        // Regra de Cramer sobre [[lon1,lat1,1],[lon2,lat2,1],[lon3,lat3,1]]
        const det = p1.lon * (p2.lat - p3.lat)
                  - p1.lat * (p2.lon - p3.lon)
                  + (p2.lon * p3.lat - p2.lat * p3.lon);

        // Determinante nulo = os três pontos estão em linha reta e não
        // definem um plano; nesse caso o terceiro não acrescenta nada.
        if (Math.abs(det) < 1e-12) return null;

        const resolver = (v1, v2, v3) => {
            const A = v1 * (p2.lat - p3.lat) - p1.lat * (v2 - v3) + (v2 * p3.lat - p2.lat * v3);
            const B = p1.lon * (v2 - v3) - v1 * (p2.lon - p3.lon) + (p2.lon * v3 - v2 * p3.lon);
            const C = p1.lon * (p2.lat * v3 - v2 * p3.lat)
                    - p1.lat * (p2.lon * v3 - v2 * p3.lon)
                    + v1 * (p2.lon * p3.lat - p2.lat * p3.lon);
            return [A / det, B / det, C / det];
        };

        const cx = resolver(p1.x, p2.x, p3.x);
        const cy = resolver(p1.y, p2.y, p3.y);
        if (Math.abs(cx[0] * cy[1] - cx[1] * cy[0]) < 1e-12) return null;

        return { tipo: 'afim', pontos: 3,
                 a: cx[0], b: cx[1], c: cx[2],
                 d: cy[0], e: cy[1], f: cy[2] };
    }

    const deltaLon = p2.lon - p1.lon;
    const deltaLat = p2.lat - p1.lat;
    if (deltaLon === 0 || deltaLat === 0) return null;

    const a = (p2.x - p1.x) / deltaLon;
    const e = (p2.y - p1.y) / deltaLat;
    return { tipo: 'linear', pontos: 2,
             a: a, b: 0, c: p1.x - a * p1.lon,
             d: 0, e: e, f: p1.y - e * p1.lat };
}

// Ponto de referência gravado -> {lat, lon, x, y} no plano, pela fórmula direta.
function pontoNoPlano(p) {
    const q = modelo.paraPlano(p.passosX, p.passosY);
    if (q.erro) return null;
    return { lat: p.lat, lon: p.lon, x: q.x, y: q.y };
}

// Os passos gravados num ponto só significam algo no modelo em que foram
// lidos: 500 passos são 500 passos de trilho na cartesiana e um ângulo no
// SCARA. Pontos de outro modelo invalidam a calibração em vez de serem
// reinterpretados — reinterpretar mandaria o braço para um lugar qualquer.
// Pontos antigos, sem o campo, são da cartesiana: foi nela que nasceram.
function calibracaoDeOutroModelo() {
    for (const k of ['p1', 'p2', 'p3']) {
        const p = calib[k];
        if (p && (p.modelo || ID_CARTESIANA) !== modelo.id) return p.modelo || ID_CARTESIANA;
    }
    return null;
}

// Por que coordParaPassos devolveria null agora, em linguagem de gente.
function motivoSemConversao() {
    if (!modelo.pronto) return 'Carregando o modelo da máquina…';
    if (modelo.erro) return 'O modelo da máquina "' + modelo.nome + '" tem um problema: ' + modelo.erro;
    const outro = calibracaoDeOutroModelo();
    if (outro) return 'A calibração deste mapa foi feita com outro modelo de máquina ("' + outro +
                      '"). Refaça a calibração com o modelo atual.';
    if (!calib.p1 || !calib.p2) return 'Sem calibração para este mapa.';
    return 'A calibração deste mapa não fecha (pontos alinhados ou na mesma latitude/longitude).';
}

function coordParaPlano(lat, lon) {
    const t = calcularTransformacao();
    if (!t) return null;
    return { x: t.a * lon + t.b * lat + t.c, y: t.d * lon + t.e * lat + t.f };
}

// Devolve passos no formato {x: motor1, y: motor2}, que é o que vai para
// maquina/alvoX e alvoY. Quando o modelo não alcança o ponto, volta com
// `inalcancavel` e o motivo — foraDoCurso() trata como fora do curso.
function coordParaPassos(lat, lon) {
    const q = coordParaPlano(lat, lon);
    if (!q) return null;
    const m = modelo.paraMotores(q.x, q.y);
    if (m.erro) return { x: NaN, y: NaN, inalcancavel: true, motivo: m.erro };
    return { x: Math.round(m.m1), y: Math.round(m.m2) };
}

function passosParaCoord(m1, m2) {
    const t = calcularTransformacao();
    if (!t) return null;
    const det = t.a * t.e - t.b * t.d;
    if (Math.abs(det) < 1e-12) return null;
    const q = modelo.paraPlano(m1, m2);
    if (q.erro) return null;
    const px = q.x - t.c, py = q.y - t.f;
    return {
        lon: ( t.e * px - t.b * py) / det,
        lat: (-t.d * px + t.a * py) / det
    };
}

// Traduz a matriz para números que significam algo no mundo físico.
// Trabalha em metros: 1 grau de longitude encolhe com o cosseno da
// latitude, e sem corrigir isso o ângulo medido sairia errado.
function diagnostico(t, latMedia) {
    const kLat = METROS_POR_GRAU_LAT;
    const kLon = METROS_POR_GRAU_LAT * Math.cos(latMedia * Math.PI / 180);

    // Imagem, em unidades do plano, de 1 metro para leste e de 1 metro para norte.
    const lesteX = t.a / kLon, lesteY = t.d / kLon;
    const norteX = t.b / kLat, norteY = t.e / kLat;

    const passosPorMetroLeste = Math.hypot(lesteX, lesteY);
    const passosPorMetroNorte = Math.hypot(norteX, norteY);

    // Os dois eixos da mesa deveriam ser perpendiculares. O desvio é a
    // melhor medida de qualidade que existe aqui: com 3 pontos o ajuste
    // é exato por construção, então não há resíduo para inspecionar.
    const cosAng = (lesteX * norteX + lesteY * norteY) /
                   (passosPorMetroLeste * passosPorMetroNorte);
    const anguloEixos = Math.acos(Math.max(-1, Math.min(1, cosAng))) * 180 / Math.PI;

    // Inclinação do mapa: normalizada para [-90, 90] porque eixo
    // invertido daria 180 graus e isso não é torção, é só sinal.
    let inclinacao = Math.atan2(lesteY, lesteX) * 180 / Math.PI;
    while (inclinacao >  90) inclinacao -= 180;
    while (inclinacao < -90) inclinacao += 180;

    return {
        metrosPorPassoX: 1 / passosPorMetroLeste,
        metrosPorPassoY: 1 / passosPorMetroNorte,
        anguloEixos: anguloEixos,
        desvioPerpendicular: Math.abs(90 - anguloEixos),
        inclinacao: inclinacao
    };
}

// Quão confiável é a calibração, em termos do que o usuário pode enxergar.
//
// A escala de um eixo é deduzida da DIFERENÇA entre dois pontos naquele eixo.
// Se essa diferença for pequena, qualquer erro de mira é multiplicado por todo
// o curso da mesa. Com 12 passos de separação em Y e 1160 de curso, errar 1
// passo ao mirar vira ~97 passos de erro na ponta — foi assim que um destino
// virou Y=192780.
//
// Cuidado: a distância combinada hypot(dx,dy) NÃO detecta isso, porque fica
// grande quando os pontos estão bem separados no outro eixo. Tem que ser por eixo.
function qualidadeCalibracao() {
    const t = calcularTransformacao();
    if (!t || !modelo.area) return null;
    const larg = modelo.area.xMax - modelo.area.xMin;
    const alt  = modelo.area.yMax - modelo.area.yMin;
    const p1 = pontoNoPlano(calib.p1), p2 = pontoNoPlano(calib.p2);

    if (t.pontos === 2) {
        const sepX = Math.abs(p2.x - p1.x);
        const sepY = Math.abs(p2.y - p1.y);
        return {
            tipo: 'eixos',
            sepX: sepX, sepY: sepY,
            largura: larg, altura: alt,
            ampX: sepX > 0 ? larg / sepX : Infinity,
            ampY: sepY > 0 ? alt / sepY : Infinity
        };
    }

    // Com 3 pontos o que importa não é cada eixo isolado, e sim o triângulo
    // não ser achatado. Área no plano, comparada com a área de trabalho.
    const p3 = pontoNoPlano(calib.p3);
    const area = Math.abs(
        (p2.x - p1.x) * (p3.y - p1.y) - (p3.x - p1.x) * (p2.y - p1.y)
    ) / 2;
    return {
        tipo: 'area',
        area: area,
        fracao: area / (larg * alt)
    };
}

// Amplificação acima disto = a escala daquele eixo veio de uma medida curta
// demais para ser confiável. 8 equivale a menos de 12,5% do curso da mesa.
const AMPLIFICACAO_MAXIMA = 8;

